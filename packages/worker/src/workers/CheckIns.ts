/**
 * Runs one check-in on a long turn: reads the session's newest messages from
 * this machine's OpenCode service, hands them to a throwaway session on a
 * small model, running a read-only agent with every tool denied, and reads
 * back its one-line verdict. The throwaway session is marked so nothing
 * checks in on it or lists it, and it's archived once it has answered. A
 * session waiting on a question or a permission prompt needs no model: it's
 * stuck on the person, and its check-in says what it waits on. Nor does one
 * queued on a shared `flock` lock: a waiter is waiting, with its place in the
 * queue, and only the holder can be stuck (`Locks`).
 */
import { Domain } from "@upkeep/api";
import { Effect, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import type * as Settings from "../settings";
import { lockVerdict, readLocks, type LockQueue } from "./Locks";
import {
  blockedOn,
  checkInPrompt,
  parseVerdict,
  permissionRequests,
  type CheckInDue,
  type CheckInVerdict,
} from "./Watch";

/** The model the throwaway agent runs on unless `checkIns.agent` says otherwise. */
export const defaultCheckInModel = "github-copilot/claude-haiku-5.5";

/** The read-only agent it runs as unless `checkIns.as` says otherwise. */
export const defaultCheckInAgent = "plan";

/** How many of the session's newest messages it reads. */
const messageLimit = 40;

/** How long the throwaway agent has to answer. */
const answerTimeout = "5 minutes";

/** The longest transcript it's given, keeping the newest end. */
const transcriptLimit = 16_000;

const Part = Schema.Struct({
  type: Schema.String,
  text: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(
    Schema.Struct({
      status: Schema.optionalKey(Schema.String),
      input: Schema.optionalKey(Schema.Unknown),
    }),
  ),
  time: Schema.optionalKey(
    Schema.Struct({ ran: Schema.optionalKey(Schema.Number) }),
  ),
});

/** A message: a person's or a synthetic one has `text`, the agent's has `content` parts. */
const Message = Schema.Struct({
  type: Schema.String,
  time: Schema.Struct({ created: Schema.Number }),
  text: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(Schema.Array(Part)),
});

export type Message = typeof Message.Type;

const Messages = Schema.Struct({ data: Schema.Array(Message) });

const Forms = Schema.Struct({ data: Schema.Array(Schema.Unknown) });

const Created = Schema.Struct({ data: Schema.Struct({ id: Schema.String }) });

const clip = (text: string, limit: number) => {
  const flat = text.replace(/\s+/g, " ").trim();

  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
};

/**
 * A session's messages as short lines, oldest first, for the throwaway agent
 * to read: what was said, and each tool call with its state, how long a
 * running one has run, and the start of its input.
 */
export const transcriptOf = (
  messages: ReadonlyArray<Message>,
  now: number,
): string => {
  const lines = messages
    .toSorted((a, b) => a.time.created - b.time.created)
    .flatMap((message): ReadonlyArray<string> => {
      const at = new Date(message.time.created).toISOString().slice(11, 16);

      if (message.content === undefined)
        return (message.text ?? "").trim() === ""
          ? [`${at} [${message.type}]`]
          : [`${at} [${message.type}] ${clip(message.text ?? "", 400)}`];

      return message.content.flatMap((part): ReadonlyArray<string> => {
        if (part.type === "text" && (part.text ?? "").trim() !== "")
          return [`${at} [${message.type}] ${clip(part.text ?? "", 600)}`];

        if (part.type === "tool") {
          const status = part.state?.status ?? "unknown";

          const ran =
            status === "running" && part.time?.ran !== undefined
              ? `, running for ${Math.round((now - part.time.ran) / 60_000)} min`
              : "";

          const input =
            part.state?.input === undefined
              ? ""
              : ` ${clip(JSON.stringify(part.state.input), 200)}`;

          return [`${at} [tool ${part.name ?? "?"}: ${status}${ran}]${input}`];
        }

        return [];
      });
    });

  const joined = lines.join("\n");

  return joined.length > transcriptLimit
    ? `…\n${joined.slice(-transcriptLimit)}`
    : joined;
};

/** A model as OpenCode takes it, from `provider/model` and a variant. */
const modelRef = (agent: {
  readonly model: string;
  readonly variant?: string;
}) => {
  const slash = agent.model.indexOf("/");

  return {
    providerID: agent.model.slice(0, slash),
    id: agent.model.slice(slash + 1),
    ...(agent.variant !== undefined && { variant: agent.variant }),
  };
};

/**
 * Ask a throwaway agent how the turn is going, and archive its session once
 * it has answered, timed out or failed. None when it gave no verdict.
 */
const askThrowaway = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  prompt: string,
  directory: string,
  title: string,
  settings: Settings.Settings["checkIns"],
) {
  const { data } = yield* HttpClientRequest.post("/api/session").pipe(
    HttpClientRequest.bodyJsonUnsafe({
      location: { directory },
      title: `Check-in: ${title}`,
      agent: settings?.as ?? defaultCheckInAgent,
      model: modelRef(settings?.agent ?? { model: defaultCheckInModel }),
      metadata: Domain.checkInMetadata,
      // Read-only whatever the agent allows: it's given everything it reads
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    }),
    client.execute,
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Created)),
  );

  const session = encodeURIComponent(data.id);

  const answer = Effect.gen(function* () {
    yield* HttpClientRequest.post(`/api/session/${session}/prompt`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ text: prompt }),
      client.execute,
    );

    // OpenCode answers once the agent stops, rather than being asked again and again
    yield* client.post(`/api/experimental/session/${session}/wait`);

    const said = yield* client
      .get(`/api/session/${session}/message`, {
        urlParams: { type: "assistant", limit: "5", order: "desc" },
      })
      .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Messages)));

    const text = said.data
      .flatMap((message) =>
        (message.content ?? []).flatMap((part) =>
          part.type === "text" ? [part.text ?? ""] : [],
        ),
      )
      .join("\n");

    return parseVerdict(text);
  }).pipe(Effect.timeout(answerTimeout));

  return yield* answer.pipe(
    Effect.ensuring(
      HttpClientRequest.patch(`/api/session/${session}`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ archived: true }),
        client.execute,
        Effect.tap(() =>
          Effect.logInfo(`Archived check-in session ${data.id}`),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Couldn't archive check-in session ${data.id}`,
            cause,
          ),
        ),
      ),
    ),
  );
});

/**
 * Check in on one long turn: what it waits on the person for when it's
 * blocked, else the throwaway agent's verdict on its newest messages. None
 * when the agent gave no verdict.
 */
export const checkIn = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  due: CheckInDue,
  previous: { readonly at: number; readonly status: string } | null,
  now: number,
  settings: Settings.Settings["checkIns"],
  home: string,
  servicePid: number | null,
) {
  const { turn } = due;
  const session = encodeURIComponent(turn.session);

  const [questions, prompts] = yield* Effect.all(
    [
      client.get(`/api/session/${session}/form`).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Forms)),
        Effect.map(({ data }) => data.length),
        Effect.orElseSucceed(() => 0),
      ),
      permissionRequests(client).pipe(
        Effect.map((all) =>
          all.filter((prompt) => prompt.sessionID === turn.session),
        ),
        Effect.orElseSucceed(() => []),
      ),
    ],
    { concurrency: 2 },
  );

  const waiting = blockedOn(questions, prompts);

  const blocked: CheckInVerdict | null =
    waiting === null ? null : { stuck: true, status: `Blocked, ${waiting}` };

  if (blocked !== null) return blocked;

  // A turn queued on a shared lock is waiting, not stuck; only its holder can be
  const queues =
    servicePid === null || turn.directory === null
      ? []
      : yield* readLocks(servicePid).pipe(
          Effect.orElseSucceed((): ReadonlyArray<LockQueue> => []),
        );

  const queued =
    turn.directory === null ? null : lockVerdict(queues, turn.directory, now);

  if (queued !== null) return queued;

  const { data } = yield* client
    .get(`/api/session/${session}/message`, {
      urlParams: { limit: String(messageLimit), order: "desc" },
    })
    .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Messages)));

  return yield* askThrowaway(
    client,
    checkInPrompt({
      turn,
      now,
      previous,
      transcript: transcriptOf(data, now),
    }),
    turn.directory ?? home,
    turn.title ?? turn.session,
    settings,
  );
});
