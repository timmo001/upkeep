/**
 * Pure: which of a session's running Code Mode scripts is stuck. OpenCode
 * gives a script no time limit, so the relay looks at each running `execute`
 * part every pass and asks this. A script is stuck when none of its inner
 * calls is running and it has made no new one for `quietFor`, or when it
 * keeps making the same call, or far too many. A call still running (a CI
 * watch, a check, a subagent, a fetch) keeps its own limit, so it never
 * counts as quiet, and one still running since the last look holds the other
 * rule off too. Times are this worker's own, from when it first saw the
 * script so, so a restarted worker is only ever later.
 */
import { Duration, Option, Schema } from "effect";

/** How long a script with no call running may go without making a new one. */
export const quietFor = Duration.minutes(2);

/** The same call with the same input this often is a loop. */
export const sameLimit = 1_000;

/** The same, for a script older than `oldAfter`. */
export const sameLimitOld = 500;

export const oldAfter = Duration.minutes(5);

/** This many calls of any kind is a loop too. */
export const totalLimit = 5_000;

/** How long a script gets to end after it's reported, before it's reported once more. */
export const againAfter = Duration.seconds(15);

export interface Script {
  /** How many calls it had made, and how many were running. */
  readonly signature: string;
  /** When that last changed, in ms. */
  readonly since: number;
  /** Which calls were running, by their place in the list. */
  readonly running: ReadonlyArray<number>;
  readonly reported?: { readonly at: number; readonly times: number };
}

/** A session's running scripts, by message and part. */
export type Scripts = ReadonlyMap<string, Script>;

export interface Stuck {
  readonly script: string;
  /** What was seen, in words for the session and the user. */
  readonly seen: string;
}

export interface Looked {
  readonly scripts: Scripts;
  readonly stuck: ReadonlyArray<Stuck>;
}

const Call = Schema.Struct({
  tool: Schema.String,
  status: Schema.String,
  input: Schema.optionalKey(Schema.Unknown),
});

const Execute = Schema.Struct({
  type: Schema.Literal("tool"),
  name: Schema.Literal("execute"),
  state: Schema.Struct({
    status: Schema.Literal("running"),
    metadata: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          toolCalls: Schema.optionalKey(Schema.Array(Call)),
        }),
      ),
    ),
  }),
  time: Schema.optionalKey(
    Schema.Struct({
      created: Schema.optionalKey(Schema.Finite),
      ran: Schema.optionalKey(Schema.Finite),
    }),
  ),
});

const decodeExecute = Schema.decodeUnknownOption(Execute);

type Calls = ReadonlyArray<typeof Call.Type>;

const count = (value: number) => value.toLocaleString("en-GB");

/** The call made most often with the same input, and how often. */
const mostRepeated = (calls: Calls) => {
  const made = new Map<string, number>();
  let tool = "";
  let times = 0;

  for (const call of calls) {
    const key = `${call.tool} ${JSON.stringify(call.input) ?? ""}`;
    const now = (made.get(key) ?? 0) + 1;

    made.set(key, now);

    if (now > times) [tool, times] = [call.tool, now];
  }

  return { tool, times };
};

const lastCall = (calls: Calls) => {
  const last = calls.at(-1);

  return last === undefined ? "it had made none" : `the last was ${last.tool}`;
};

/** What makes a script stuck now, or none. */
const seenIn = (
  calls: Calls,
  running: ReadonlyArray<number>,
  before: Script | undefined,
  since: number,
  ran: number | undefined,
  now: number,
): string | undefined => {
  if (running.length === 0 && now - since >= Duration.toMillis(quietFor))
    return `no new call for ${Duration.toMinutes(quietFor)} minutes (${lastCall(calls)})`;

  // A quick loop has a call running at most looks, but never the same one
  // twice. A script not looked at before can't show which of the two it is
  if (
    running.length > 0 &&
    (before === undefined ||
      running.some((index) => before.running.includes(index)))
  )
    return undefined;

  const most = mostRepeated(calls);
  const old = ran !== undefined && now - ran > Duration.toMillis(oldAfter);

  if (most.times >= (old ? sameLimitOld : sameLimit))
    return `the same ${most.tool} call ${count(most.times)} times`;

  return calls.length >= totalLimit
    ? `${count(calls.length)} calls in all (${lastCall(calls)})`
    : undefined;
};

/** The message a script `look` named is in. */
export const messageOf = (script: string) =>
  script.slice(0, script.lastIndexOf(":"));

/** When the script started, while it's still running; none once it isn't. */
export const stillRunning = (
  message: { readonly content?: ReadonlyArray<Schema.Json> | undefined },
  script: string,
) =>
  decodeExecute(
    message.content?.[Number(script.slice(script.lastIndexOf(":") + 1))],
  ).pipe(Option.map((part) => part.time?.ran ?? part.time?.created));

/**
 * One look at a session's newest messages: what to remember of its running
 * scripts, and which of them to report. A script is reported when first found
 * stuck, and once more if it still is `againAfter` later.
 */
export const look = (
  before: Scripts,
  messages: ReadonlyArray<{
    readonly id: string;
    readonly content?: ReadonlyArray<Schema.Json> | undefined;
  }>,
  now: number,
): Looked => {
  const scripts = new Map<string, Script>();
  const stuck: Array<Stuck> = [];

  for (const message of messages)
    for (const [index, content] of (message.content ?? []).entries()) {
      const part = Option.getOrUndefined(decodeExecute(content));

      if (part === undefined) continue;

      const script = `${message.id}:${index}`;
      const calls = part.state.metadata?.toolCalls ?? [];

      const running = calls.flatMap((call, at) =>
        call.status === "running" ? [at] : [],
      );

      const signature = `${calls.length}:${running.length}`;
      const known = before.get(script);
      const since = known?.signature === signature ? known.since : now;

      const seen = seenIn(
        calls,
        running,
        known,
        since,
        part.time?.ran ?? part.time?.created,
        now,
      );

      const times = known?.reported?.times ?? 0;

      const due =
        seen !== undefined &&
        times < 2 &&
        (known?.reported === undefined ||
          now - known.reported.at >= Duration.toMillis(againAfter));

      if (due) stuck.push({ script, seen });

      const reported = due ? { at: now, times: times + 1 } : known?.reported;

      scripts.set(script, {
        signature,
        since,
        running,
        ...(reported !== undefined && { reported }),
      });
    }

  return { scripts, stuck };
};
