/**
 * Where an open request has got to, worked out from what's seen of its
 * coordinator. Every word is a literal here: a light user's page must never be
 * given a tool's name or arguments, anyone else's request, or anything said by
 * an agent. "Something went wrong" means the answer isn't coming, so a clock
 * never overrules a sign of life, and when unsure the calmer status wins.
 */
import { RequestId } from "@upkeep/api/ids";
import { answering } from "@upkeep/api/held/order";
import type { Held } from "@upkeep/api/held/Schema";
import type { MessageStatus } from "@upkeep/api/requests/Schema";
import type {
  SessionState,
  TranscriptMessage,
} from "@upkeep/api/sessions/Schema";
import type { Work } from "@upkeep/api/work/Schema";
import { DateTime, Duration, Option, Schema } from "effect";
import { activityOf, endedIn, startedIn } from "../sessions/stuck.ts";

const queued = (text: string): MessageStatus => ({ kind: "queued", text });
const working = (text: string): MessageStatus => ({ kind: "working", text });
const waiting = (text: string): MessageStatus => ({ kind: "waiting", text });
const problem = (text: string): MessageStatus => ({ kind: "problem", text });

export const words = {
  turn: queued("Waiting its turn"),
  sent: queued("Request sent"),
  thinking: working("Thinking"),
  looking: working("Looking into it"),
  cameras: working("Checking the cameras"),
  house: working("Checking the house"),
  updating: working("Updating the house"),
  web: working("Checking the web"),
  system: working("Checking the system"),
  writing: working("Writing the reply"),
  worked: working("Being worked on"),
  you: waiting("Waiting for you"),
  review: waiting("Waiting for your review"),
  ready: { kind: "done", text: "Ready" } satisfies MessageStatus,
  server: problem("Waiting for the server"),
  wrong: problem("Something went wrong"),
};

const minutes = (count: number) => Duration.toMillis(Duration.minutes(count));

/** Without a reply, after its turn is over, before it's given up on. */
const lostAfter = Duration.toMillis(Duration.seconds(45));
const startingFor = minutes(5);
const quietFor = minutes(5);
const toolFor = minutes(15);
const interimFor = minutes(15);
const awayShown = minutes(2);
const awayFor = minutes(15);
export const readyFor = minutes(24 * 60);

/**
 * The request ids in the headers `envelope.ts` writes. What the person says is
 * always quoted, so no line of theirs can start a header.
 */
const header =
  /^(?:A request from home|A message from the user)[^\n]*\n\nRequest: (req_[0-9A-Z]+)$/gm;

export const envelopeRequestIds = (text: string): ReadonlyArray<RequestId> =>
  Array.from(text.matchAll(header), (found) => RequestId.make(found[1] ?? ""));

const ToolPart = Schema.Struct({
  type: Schema.Literal("tool"),
  name: Schema.String,
  state: Schema.Struct({
    status: Schema.String,
    input: Schema.optionalKey(Schema.Unknown),
    metadata: Schema.optionalKey(Schema.Unknown),
  }),
  time: Schema.optionalKey(
    Schema.Struct({
      created: Schema.optionalKey(Schema.Finite),
      ran: Schema.optionalKey(Schema.Finite),
    }),
  ),
});

export type ToolPart = typeof ToolPart.Type;

const decodeTool = Schema.decodeUnknownOption(ToolPart);

const toolsOf = (message: TranscriptMessage): ReadonlyArray<ToolPart> =>
  Array.isArray(message.parts)
    ? message.parts.flatMap((part) => Option.toArray(decodeTool(part)))
    : [];

const decodeCalls = Schema.decodeUnknownOption(
  Schema.Struct({
    toolCalls: Schema.Array(Schema.Struct({ tool: Schema.String })),
  }),
);

const decodeCode = Schema.decodeUnknownOption(
  Schema.Struct({ code: Schema.String }),
);

const named =
  /\btools(?:\.([A-Za-z_]\w*)|\[\s*["']([\w-]+)["']\s*\])(?:\.([A-Za-z_]\w*)|\[\s*["']([\w-]+)["']\s*\])?/g;

/** The tools a Code Mode call is on, newest first: what it reports, else what its code names. */
const calledBy = (part: ToolPart): ReadonlyArray<string> => {
  const reported = Option.match(decodeCalls(part.state.metadata), {
    onNone: () => [],
    onSome: ({ toolCalls }) => toolCalls.map((call) => call.tool).toReversed(),
  });

  if (reported.length > 0) return reported;

  return Option.match(decodeCode(part.state.input), {
    onNone: () => [],
    onSome: ({ code }) =>
      Array.from(code.matchAll(named), (found) =>
        [found[1] ?? found[2], found[3] ?? found[4]]
          .filter((segment) => segment !== undefined)
          .join("."),
      ).toReversed(),
  });
};

const domainOf = (tool: string): MessageStatus | undefined => {
  const [namespace] = tool.split(".");

  if (namespace === "kestrel") return words.cameras;

  if (tool === "ha-bridge.call_action") return words.updating;

  if (namespace === "ha-bridge") return words.house;

  return namespace === "systemd" ||
    namespace === "system-bridge" ||
    namespace === "pitchfork" ||
    namespace === "triage"
    ? words.system
    : undefined;
};

/** What a running tool is shown as, or nothing while its input is still being written. */
export const activityPhrase = (part: ToolPart): MessageStatus | undefined => {
  // OpenCode 2.7.0 renamed `webfetch` to `fetch`; older servers still say the first
  if (["websearch", "webfetch", "fetch"].includes(part.name)) return words.web;

  if (part.name !== "execute") return words.looking;

  if (part.state.status !== "running") return undefined;

  const called = calledBy(part);
  const domain = called.map(domainOf).find((found) => found !== undefined);

  if (domain !== undefined) return domain;

  return called.length > 0 &&
    called.every((tool) => tool === "upkeep_requests_reply")
    ? words.writing
    : words.looking;
};

export interface Turn {
  /** The requests that started the turn now running, or the last one. */
  readonly ids: ReadonlyArray<RequestId>;
  /** The requests given to turns before it. */
  readonly earlier: ReadonlyArray<RequestId>;
  /** Whether where the turn began was in what was read. */
  readonly complete: boolean;
  readonly activity: number;
  /** When the newest background work still out was started. */
  readonly background: number | undefined;
  readonly tool:
    | { readonly phrase: MessageStatus | undefined; readonly started: number }
    | undefined;
}

const runningTool = (messages: ReadonlyArray<TranscriptMessage>) => {
  const latest = messages.find((message) => message.role !== "system");

  if (latest?.role !== "assistant") return undefined;

  const part = toolsOf(latest).findLast(
    (each) =>
      each.state.status === "running" || each.state.status === "streaming",
  );

  return part === undefined
    ? undefined
    : {
        phrase: activityPhrase(part),
        started:
          part.time?.ran ??
          part.time?.created ??
          DateTime.toEpochMillis(latest.at),
      };
};

const backgroundOf = (messages: ReadonlyArray<TranscriptMessage>) => {
  const ended = new Set<string>();
  const out: Array<number> = [];

  for (const message of messages) {
    const over = endedIn(message);

    if (over !== undefined) ended.add(over);

    for (const { id, at } of startedIn(message))
      if (!ended.has(id)) out.push(at);
  }

  return out.length === 0 ? undefined : Math.max(...out);
};

/**
 * Reads a transcript, newest first. A turn began at the newest prompts that
 * follow a reply which failed or called no tool: one delivered between a turn's
 * steps joins it.
 */
export const turnSnapshot = (
  messages: ReadonlyArray<TranscriptMessage>,
): Turn => {
  const ids: Array<RequestId> = [];
  const earlier: Array<RequestId> = [];
  let prompted = false;
  let complete = false;

  for (const message of messages) {
    if (message.role === "user") {
      (complete ? earlier : ids).push(...envelopeRequestIds(message.text));
      prompted = true;
    } else if (message.role === "assistant" && prompted && !complete) {
      if (message.error === undefined && toolsOf(message).length > 0)
        prompted = false;
      else complete = true;
    }
  }

  return {
    ids,
    earlier,
    complete,
    activity: Math.max(0, ...messages.map(activityOf)),
    background: backgroundOf(messages),
    tool: runningTool(messages),
  };
};

/** A request with no final reply. */
export interface Asked {
  readonly id: RequestId;
  /** From the user's own thread, which alone is told it waits for them. */
  readonly owner: boolean;
  readonly at: number;
  readonly interimAt: number | undefined;
  /** A request sent after it on the same thread has had its answer. */
  readonly passedOver: boolean;
}

/** What's seen of the coordinator a request was given to. */
export interface Look {
  readonly now: number;
  readonly session:
    | {
        readonly state: SessionState;
        readonly startedAt: number;
        /** When it entered that state. */
        readonly since: number;
        readonly stoppedAt: number | undefined;
      }
    | undefined;
  /** Set while the session's machine is disconnected. */
  readonly awaySince: number | undefined;
  /** Requests still waiting on the server to be given to a session. */
  readonly stored: ReadonlySet<RequestId>;
  /** The turn now, or nothing when the transcript hasn't been read. */
  readonly turn: Turn | undefined;
  /** The requests in the running turn. */
  readonly inTurn: ReadonlySet<RequestId>;
  /** Every request seen given to a turn. */
  readonly seen: ReadonlySet<RequestId>;
  /** When it last began to wait on a coordinator or a subagent still at work. */
  readonly awaitingSince: number | undefined;
}

/** What's kept of a request between looks. */
export interface Kept {
  readonly status: MessageStatus | undefined;
  /** The last sign that an answer is coming. */
  readonly life: number;
  readonly lostSince?: number | undefined;
  /** Given up on after its turn: only a sign of its own brings it back. */
  readonly gone?: boolean | undefined;
}

export const statusOf = (
  request: Asked,
  look: Look,
  previous: Kept | undefined,
): Kept => {
  const { now, session, turn } = look;

  // A machine that's back isn't waited for any more
  const kept =
    look.awaySince === undefined && previous?.status === words.server
      ? { ...previous, status: undefined }
      : previous;

  const life = Math.max(request.at, request.interimAt ?? 0, kept?.life ?? 0);

  const awaiting =
    look.awaitingSince !== undefined && look.awaitingSince >= request.at;

  const is = (status: MessageStatus, at = life): Kept => ({
    status,
    life: at,
  });

  const away =
    look.awaySince === undefined
      ? undefined
      : now - Math.max(look.awaySince, request.at);

  if (look.stored.has(request.id)) {
    if (away !== undefined && away >= awayFor) return is(words.wrong);

    return is(
      away !== undefined && away >= awayShown ? words.server : words.turn,
    );
  }

  const inTurn = look.inTurn.has(request.id);
  const delivered = inTurn || look.seen.has(request.id);
  const interim = request.interimAt !== undefined;

  /** Nothing is coming from any turn: given a little while for one to take it up. */
  const lost = (since: number): Kept => {
    const from = kept?.lostSince ?? since;
    const gone = kept?.gone === true || now - from >= lostAfter;

    // Passed over, it may have been answered along with the later one
    const given = request.passedOver ? undefined : words.wrong;

    return {
      status: gone ? given : (kept?.status ?? words.thinking),
      life,
      lostSince: from,
      gone,
    };
  };

  // Only the turn that failed: what is still queued is taken by a later one
  if (
    session?.state === "idle" &&
    session.stoppedAt !== undefined &&
    session.stoppedAt >= request.at &&
    inTurn
  )
    return { status: words.wrong, life, gone: true };

  if (session === undefined || session.state === "ended") return lost(now);

  if (kept?.gone === true && !inTurn && !awaiting) return kept;

  if (away !== undefined) {
    if (away >= awayFor) return is(words.wrong);

    return is(away >= awayShown ? words.server : (kept?.status ?? words.turn));
  }

  // Older than the session and not in its transcript: an earlier one had it,
  // or it's about to be given, which the grace allows for
  if (
    (session.state === "running" || session.state === "waiting") &&
    turn !== undefined &&
    !delivered &&
    request.at < session.startedAt
  ) {
    if (awaiting) return is(words.looking, now);

    return interim && now - life < interimFor ? is(words.looking) : lost(now);
  }

  switch (session.state) {
    case "starting":
      return is(
        now - Math.max(session.since, request.at) >= startingFor
          ? words.wrong
          : words.thinking,
      );
    case "compacting":
      return is(kept?.status ?? words.turn, now);
    case "waiting":
      if (request.owner) return is(words.you, now);

      return is(delivered ? words.looking : words.turn, now);
    case "running": {
      if (turn === undefined) return is(kept?.status ?? words.thinking, now);

      if (inTurn) {
        const busy =
          awaiting ||
          (turn.tool !== undefined && now - turn.tool.started < toolFor);

        const last = busy
          ? now
          : Math.max(
              life,
              turn.activity,
              turn.tool === undefined ? 0 : turn.tool.started + toolFor,
            );

        if (now - last >= quietFor) return is(words.wrong, last);

        const quiet = interim ? words.looking : words.thinking;

        // A tool is only said when it can be for no other request
        return is(
          look.inTurn.size === 1 ? (turn.tool?.phrase ?? quiet) : quiet,
          last,
        );
      }

      // Not taken yet: it's next, and the coordinator is at work
      if (!delivered) return is(words.turn, now);

      if (awaiting) return is(words.looking, now);

      if (interim && now - life < interimFor) return is(words.looking);

      // On to someone else's request, or else carrying on by itself
      return look.inTurn.size > 0 ? lost(now) : is(words.looking, now);
    }

    case "idle":
      if (awaiting) return is(words.looking, now);

      if (interim)
        return is(now - life < interimFor ? words.looking : words.wrong);

      return lost(Math.max(session.since, request.at));
  }
};

/**
 * Where the work a reply started has got to. One the user turned down is never
 * said to be ready.
 */
export const workStatus = (
  work: Pick<Work, "state" | "updatedAt">,
  held: ReadonlyArray<
    Pick<Held, "kind" | "state" | "answer" | "withCoordinator">
  >,
  owner: boolean,
  now: number,
): MessageStatus | undefined => {
  if (work.state === "done") {
    const declined = held.some(
      (item) =>
        (item.kind === "decision" || item.kind === "review") &&
        (item.answer?.choice === "no" || item.answer?.choice === "drop"),
    );

    return !declined && now - DateTime.toEpochMillis(work.updatedAt) < readyFor
      ? words.ready
      : undefined;
  }

  if (owner) {
    const open = new Set(
      held.flatMap((item) =>
        item.state === "open" && !answering(item) ? [item.kind] : [],
      ),
    );

    if (work.state === "review" && (open.has("review") || open.has("decision")))
      return words.review;

    if (
      work.state === "todo" ||
      open.has("decision") ||
      open.has("asks-you") ||
      open.has("permission") ||
      open.has("failure")
    )
      return words.you;

    return work.state === "backlog" ? words.sent : words.worked;
  }

  return work.state === "backlog" || work.state === "todo"
    ? words.sent
    : words.worked;
};
