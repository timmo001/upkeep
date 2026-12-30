/**
 * Pure: when a session has stalled, and what to tell its coordinator. A
 * session `starting` for `startingStuckAfter`, `running` with no message or
 * tool activity for `runningStuckAfter`, or `waiting` on a permission for
 * `waitingStuckAfter`, is stalled. Activity is the newest of its latest
 * message's time and the times of that message's parts, so a tool starting or
 * finishing counts. The check runs every `checkStuckEvery`. Also what a
 * worker going idle tells its coordinator: its last message, and whether the
 * turn ended with a report, is waiting on something it started or stopped
 * partway. A waiting idle is quiet; a message that asks or waits on its
 * coordinator, or reports anything, is a report and wakes it.
 */
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { DateTime, Duration, Match, Option, Schema } from "effect";

export const startingStuckAfter = Duration.minutes(5);

export const runningStuckAfter = Duration.minutes(30);

export const waitingStuckAfter = Duration.minutes(10);

export const checkStuckEvery = Duration.minutes(1);

/** A session whose script is stuck again within this is only stopped, and the user told. */
export const scriptAgainWithin = Duration.minutes(15);

/** What a session is told as its stuck script is stopped; `again` for the second time. */
export const scriptStuckText = (seen: string, again: boolean) =>
  `Stopped a script that was stuck: ${seen}.\n\n${
    again
      ? `That's the second time in ${Duration.toMinutes(scriptAgainWithin)} minutes, so Upkeep didn't ask you to carry on. Never run it unchanged.`
      : "Upkeep interrupted your turn to stop it. Find out why it got stuck before running it again, and never run it unchanged."
  }`;

/** What a parent is told about its subagent, which OpenCode only calls cancelled. */
export const scriptStuckParentText = (
  subagent: { readonly title: string; readonly id: string },
  seen: string,
  again: boolean,
) =>
  `Stopped a script that was stuck${again ? " again" : ""} in your subagent ${subagent.title} (${subagent.id}): ${seen}.\n\n${
    again
      ? "Upkeep stopped it and didn't ask it to carry on, so no more will come from it: carry on without it, and don't run the same script unchanged."
      : "OpenCode reports it cancelled because Upkeep interrupted it. It has been told why and is carrying on, so wait for its next result rather than starting another."
  }`;

/**
 * How long a background shell or subagent counts as out. One lost in an
 * OpenCode restart never sends its result, so it can't count for ever; two
 * hours outlasts a full suite queued behind others on a busy machine.
 */
export const backgroundFor = Duration.hours(2);

/** How long after a background result its turn has to start. */
export const turnDueWithin = Duration.minutes(5);

export interface Stall {
  readonly kind: "starting" | "running" | "waiting";
  /** How long it has been so, in minutes. */
  readonly minutes: number;
}

export interface Look {
  readonly state: string;
  readonly until: string | null;
  readonly now: number;
  /** When the session entered this state, in ms: for `starting`, when it started; otherwise when the server first saw it so. */
  readonly since: number;
  /** The newest message or tool activity, in ms, when it has been read. */
  readonly activity: number | undefined;
}

const minutesSince = (now: number, then: number) =>
  Math.floor((now - then) / 60_000);

/** The stall a session is in, or none. */
export const stallOf = (look: Look): Stall | undefined => {
  if (look.state === "starting")
    return look.now - look.since >= Duration.toMillis(startingStuckAfter)
      ? { kind: "starting", minutes: minutesSince(look.now, look.since) }
      : undefined;

  if (look.state === "running") {
    const last = look.activity ?? look.since;

    return look.now - last >= Duration.toMillis(runningStuckAfter)
      ? { kind: "running", minutes: minutesSince(look.now, last) }
      : undefined;
  }

  if (look.state === "waiting" && look.until?.startsWith("permission") === true)
    return look.now - look.since >= Duration.toMillis(waitingStuckAfter)
      ? { kind: "waiting", minutes: minutesSince(look.now, look.since) }
      : undefined;

  return undefined;
};

const Part = Schema.Struct({
  type: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  text: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        status: Schema.optionalKey(Schema.NullOr(Schema.String)),
        // Each tool's own shape, so it's decoded apart and can't drop the part
        metadata: Schema.optionalKey(Schema.Unknown),
      }),
    ),
  ),
  time: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        created: Schema.optionalKey(Schema.Finite),
        ran: Schema.optionalKey(Schema.Finite),
        completed: Schema.optionalKey(Schema.Finite),
      }),
    ),
  ),
});

const decodePart = Schema.decodeUnknownOption(Part);

const partsOf = (message: TranscriptMessage) =>
  Array.isArray(message.parts)
    ? message.parts.flatMap((part) => Option.toArray(decodePart(part)))
    : [];

/** The newest time in a message, in ms: its own, or any of its parts'. */
export const activityOf = (message: TranscriptMessage): number =>
  Math.max(
    DateTime.toEpochMillis(message.at),
    ...partsOf(message).flatMap((part) =>
      Object.values(part.time ?? {}).filter((time) => time !== undefined),
    ),
  );

/** A tool's metadata when what it started carries on in the background. */
const Running = Schema.Struct({
  status: Schema.Literal("running"),
  shellID: Schema.optionalKey(Schema.String),
  sessionID: Schema.optionalKey(Schema.String),
});

const decodeRunning = Schema.decodeUnknownOption(Running);

/** The background shells and subagents a message's tool calls started, and when. */
export const startedIn = (message: TranscriptMessage) =>
  partsOf(message).flatMap((part) => {
    if (
      part.type !== "tool" ||
      (part.name !== "shell" && part.name !== "subagent")
    )
      return [];

    const running = Option.getOrUndefined(decodeRunning(part.state?.metadata));
    const id = running?.shellID ?? running?.sessionID;

    return id === undefined
      ? []
      : [{ id, at: part.time?.created ?? DateTime.toEpochMillis(message.at) }];
  });

/** OpenCode's message that background work sent something back. */
export const isBackgroundResult = (message: TranscriptMessage) =>
  message.role === "system" && message.text.startsWith("<background-result ");

const resultOf =
  /^<background-result kind="\w+" (?:id|sessionID)="([^"]+)" state="([^"]+)"/;

/** The background work a message says is over. A `running` result is from a subagent that's still going. */
export const endedIn = (message: TranscriptMessage) => {
  if (!isBackgroundResult(message)) return undefined;

  const [, id, state] = resultOf.exec(message.text) ?? [];

  return state === "running" ? undefined : id;
};

/**
 * Looks through a page of a transcript, newest first, for background work
 * still out: true once one is found, false once nothing older could count,
 * undefined to read further back. `ended` gathers what newer messages said
 * was over, across pages.
 */
export const backgroundIn = (
  messages: ReadonlyArray<TranscriptMessage>,
  ended: Set<string>,
  now: number,
): boolean | undefined => {
  const long = Duration.toMillis(backgroundFor);

  for (const message of messages) {
    const over = endedIn(message);

    if (over !== undefined) ended.add(over);

    if (
      startedIn(message).some(({ id, at }) => !ended.has(id) && now - at < long)
    )
      return true;

    if (now - activityOf(message) >= long) return false;
  }

  return undefined;
};

/** Whether a background result has only just come in, so its turn is about to start. */
export const turnDue = (message: TranscriptMessage, now: number) =>
  isBackgroundResult(message) &&
  now - DateTime.toEpochMillis(message.at) < Duration.toMillis(turnDueWithin);

const clip = (text: string, limit: number) => {
  const flat = text.replace(/\s+/g, " ").trim();

  return flat.length > limit ? `${flat.slice(0, limit)}...` : flat;
};

/** What a message shows the session was doing, in a line. */
export const lastDoing = (message: TranscriptMessage | undefined): string => {
  if (message === undefined) return "nothing yet, it has no messages";

  if (message.role === "system")
    return isBackgroundResult(message)
      ? "reading a background result"
      : "reading a system message";

  const tools = partsOf(message).filter((part) => part.type === "tool");

  // One still running is what it's on, whatever finished beside it
  const tool =
    tools.findLast((part) => part.state?.status === "running") ?? tools.at(-1);

  if (tool !== undefined)
    return `a ${tool.name ?? "tool"} call (${tool.state?.status ?? "unknown"})`;

  if (message.text.trim() === "")
    return `${message.role === "user" ? "reading" : "writing"} a message`;

  return message.role === "user"
    ? `working on a message: ${clip(message.text, 160)}`
    : `writing: ${clip(message.text, 160)}`;
};

/** The wake the coordinator gets for a stall. */
export const stuckText = (input: {
  readonly title: string;
  readonly session: string;
  readonly stall: Stall;
  readonly until: string | null;
  readonly last: TranscriptMessage | undefined;
}) => {
  const who = `${input.title} (${input.session})`;

  const what = Match.value(input.stall.kind).pipe(
    Match.when(
      "starting",
      () =>
        `has been starting for ${input.stall.minutes} minutes and OpenCode hasn't reported it running`,
    ),
    Match.when(
      "running",
      () =>
        `looks stuck: it has been running for ${input.stall.minutes} minutes with no new message or tool activity`,
    ),
    Match.when(
      "waiting",
      () =>
        `has been waiting ${input.stall.minutes} minutes on ${input.until ?? "a permission"}`,
    ),
    Match.exhaustive,
  );

  return input.stall.kind === "starting"
    ? `${who} ${what}. sessions.transcript reads its output.`
    : `${who} ${what}. It was last doing ${lastDoing(input.last)}. sessions.transcript reads its output.`;
};

const askingWords =
  /\b(?:let me know|please confirm|confirm|say if|tell me|I need|need you|your (?:wake|go(?:-ahead)?|reply|approval|answer|decision|call|word|input)|awaiting your|waiting (?:for|on) your?)\b/i;

/** A message's own words: no code blocks, inline code or quoted lines. */
const ownWords = (text: string) =>
  text
    .replace(/```[\s\S]*?(?:```|$)/g, "")
    .replace(/`[^`\n]*`/g, "")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(">"))
    .join("\n");

/** Whether a message asks, or waits on, its coordinator: a question, or a request for a reply, go-ahead or approval. */
export const asksYou = (text: string): boolean => {
  const own = ownWords(text);

  return /\?(?=\s|$|["')\]])/.test(own) || askingWords.test(own);
};

/** Wording of a message that says its turn is waiting on something rather than finished. */
const waitingWords =
  /\b(?:waiting|awaiting|stand(?:ing)? by|will (?:wait|check back)|checking back|(?:still|(?:is|are)(?: all)?) running)\b|\bI(?:'ll|’ll| will) (?:continue|carry on|pick up|resume|check)\b[^.;!?]*\b(?:when|once|after) (?:it|they|both|all)\b/i;

/** What an agent starts and then waits on: a check, suite, test, CI or publish run, build, swap, watch or background job. */
const startedThings =
  /\b(?:checks?|suites?|tests?|CI|runs?|running|publish|builds?|swaps?|watch(?:es)?|jobs?|background|lint|deploy|workflow|notice|for it to (?:finish|report|complete|time out))\b/i;

/** Words that say something got done or went wrong, so a closing sentence is an outcome. */
const outcomeWords =
  /\b(?:pushed|committed|done|passed|fixed|landed|merged|green|finished|completed|failed)\b/i;

/** Headings, bold lead-ins, bullets, numbered lists and tables: how a report is laid out. */
const reportLayout = /^\s*(?:#{1,6}\s|\*\*|\||[-*+]\s|\d+[.)]\s)/m;

/** A status line is short; anything longer than this is a report. */
const statusLength = 300;

/** A note that long, with background work still out, is more than a note about the wait. */
const noteLength = 600;

/**
 * Whether a message reads as a report even with background work out, as one
 * that left a dev server or a watch running does: laid out as one, or long.
 */
export const readsAsReport = (text: string): boolean =>
  text.trim().length > noteLength || reportLayout.test(ownWords(text));

const closingSentence = (text: string) =>
  text.split(/[.!?]\s+/).findLast((sentence) => sentence.trim() !== "") ?? text;

/**
 * Whether a message says its turn is paused on something the agent itself
 * started, and is neither a report nor aimed at its coordinator. An interim
 * result earlier in a short status ("the Chat suite passed. Waiting on
 * Settings.") stays a wait; a closing sentence with a result, a long message,
 * a list or a heading does not. Anything in doubt is not waiting: a needless
 * wake costs little, a silent report costs the work.
 */
export const saysWaiting = (text: string): boolean => {
  const said = text.trim();

  return (
    said.length <= statusLength &&
    waitingWords.test(said) &&
    startedThings.test(said) &&
    !outcomeWords.test(closingSentence(said)) &&
    !reportLayout.test(said) &&
    !asksYou(said)
  );
};

/** How a turn ended: with a report, paused on something it started, or neither. */
export type Ending = "report" | "waiting" | "stopped";

const unfinished = (message: TranscriptMessage) =>
  partsOf(message).some(
    (part) =>
      part.type === "tool" &&
      part.state?.status !== "completed" &&
      part.state?.status !== "error",
  );

/**
 * How a turn ended, from its newest message. `stopped`: not the agent's, with
 * no text, or ending on a tool call left unfinished. `waiting`: the agent's
 * short status that it is waiting on something it started (checks, a build,
 * CI), with no result and nothing for its coordinator. `report`: the rest of
 * the agent's text, including anything that asks or waits on its coordinator.
 */
export const endingOf = (message: TranscriptMessage | undefined): Ending => {
  if (
    message === undefined ||
    message.role !== "assistant" ||
    message.text.trim() === "" ||
    unfinished(message)
  )
    return "stopped";

  return saysWaiting(message.text) ? "waiting" : "report";
};

const trimLast = 600;

/** What a worker going idle tells its coordinator: its last message, trimmed, and how the turn ended. */
export const idleText = (input: {
  readonly title: string;
  readonly session: string;
  readonly last: TranscriptMessage | undefined;
  /** How the turn ended, where more than its last message says so. */
  readonly ending?: Ending;
  /** It reports with background work still out. */
  readonly background?: boolean;
}) => {
  const who = `${input.title} (${input.session}) is idle`;

  if (input.last === undefined)
    return `${who}. It has no messages. sessions.transcript reads its output.`;

  const ended = Match.value(input.ending ?? endingOf(input.last)).pipe(
    Match.when("report", () => "Its turn ended with a report"),
    Match.when(
      "waiting",
      () => "Its turn is paused, waiting on something it started",
    ),
    Match.when(
      "stopped",
      () => `Its turn stopped partway, last doing ${lastDoing(input.last)}`,
    ),
    Match.exhaustive,
  );

  // A system message is OpenCode's, not the worker's words
  const said =
    input.last.role === "system" || input.last.text.trim() === ""
      ? ""
      : ` Its last message: ${clip(input.last.text, trimLast)}`;

  const running = input.background
    ? " It still has background work running."
    : "";

  return `${who}. ${ended}.${running}${said} sessions.transcript reads its output.`;
};
