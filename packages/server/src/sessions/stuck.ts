/**
 * Pure: when a session has stalled, and what to tell its coordinator. A
 * session `starting` for `startingStuckAfter`, `running` with no message or
 * tool activity for `runningStuckAfter`, or `waiting` on a permission for
 * `waitingStuckAfter`, is stalled. Activity is the newest of its latest
 * message's time and the times of that message's parts, so a tool starting or
 * finishing counts. The check runs every `checkStuckEvery`. Also what a
 * worker going idle tells its coordinator: its last message, and whether the
 * turn ended with a report, is waiting on something it started or stopped
 * partway. Only a waiting idle that asks the coordinator something wakes it.
 */
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { DateTime, Duration, Match, Option, Schema } from "effect";

export const startingStuckAfter = Duration.minutes(5);

export const runningStuckAfter = Duration.minutes(30);

export const waitingStuckAfter = Duration.minutes(10);

export const checkStuckEvery = Duration.minutes(1);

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

const clip = (text: string, limit: number) => {
  const flat = text.replace(/\s+/g, " ").trim();

  return flat.length > limit ? `${flat.slice(0, limit)}...` : flat;
};

/** What a message shows the session was doing, in a line. */
export const lastDoing = (message: TranscriptMessage | undefined): string => {
  if (message === undefined) return "nothing yet, it has no messages";

  const tool = partsOf(message).findLast((part) => part.type === "tool");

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

/** Wording of a message that says its turn is waiting on something rather than finished. */
const waitingWords =
  /\b(waiting|awaiting|stand(?:ing)? by|will (?:wait|check back)|checking back|still running)\b/i;

const tailLength = 300;

/** Whether a message's closing words say it is waiting on something, so it isn't an outcome. */
export const saysWaiting = (text: string): boolean =>
  waitingWords.test(text.trim().slice(-tailLength));

/** How a turn ended: with a report, paused on something it started, or neither. */
export type Ending = "report" | "waiting" | "stopped";

/**
 * How a turn ended, from its newest message. `waiting`: the agent's, closing
 * by saying it is waiting on something it started (checks, a build, CI, a
 * reply). `report`: the agent's, with text and no tool call left unfinished.
 * `stopped`: anything else, such as ending on a tool call, with no text, or on
 * a message of the person's.
 */
export const endingOf = (message: TranscriptMessage | undefined): Ending => {
  if (
    message === undefined ||
    message.role !== "assistant" ||
    message.text.trim() === ""
  )
    return "stopped";

  if (saysWaiting(message.text)) return "waiting";

  return partsOf(message).every(
    (part) =>
      part.type !== "tool" ||
      part.state?.status === "completed" ||
      part.state?.status === "error",
  )
    ? "report"
    : "stopped";
};

const asking = /\?|\bI need\b|\bneed you\b|\btell me\b/i;

/** Whether a message's closing words ask the coordinator something. */
export const asksYou = (text: string): boolean =>
  asking.test(text.trim().slice(-tailLength));

const trimLast = 600;

/** What a worker going idle tells its coordinator: its last message, trimmed, and how the turn ended. */
export const idleText = (input: {
  readonly title: string;
  readonly session: string;
  readonly last: TranscriptMessage | undefined;
}) => {
  const who = `${input.title} (${input.session}) is idle`;

  if (input.last === undefined)
    return `${who}. It has no messages. sessions.transcript reads its output.`;

  const ended = Match.value(endingOf(input.last)).pipe(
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

  const said =
    input.last.text.trim() === ""
      ? ""
      : ` Its last message: ${clip(input.last.text, trimLast)}`;

  return `${who}. ${ended}.${said} sessions.transcript reads its output.`;
};
