/**
 * The heal's rules, a pure module. A failed run emits `automation.failed`
 * with what `FailedRun` carries, and the `heal` automation's script check
 * classifies the failure text (`classify`) and decides (`decide`): a lost
 * lease or a rate limit is retried once; a missing token, permission or tool
 * parks the repository and holds a failure; a failure already open for the
 * same automation, repository and cause is attached to, not held again;
 * anything else goes to an investigator. A heal never triggers a heal.
 */
import { Predicate, Schema } from "effect";
import { AutomationId, CoordinatorId, RunId } from "../ids.ts";
import { Fired } from "./Schema.ts";

/** What `automation.failed` carries in its payload: the failed run, enough to retry it, and why it failed. */
export const FailedRun = Schema.Struct({
  run: RunId,
  automation: AutomationId,
  title: Schema.String,
  coordinator: CoordinatorId,
  /** The failure text, cut short. */
  summary: Schema.String,
  fired: Fired,
});

export interface FailedRun extends Schema.Schema.Type<typeof FailedRun> {}

export const Cause = Schema.Literals([
  "lost-lease",
  "rate-limit",
  "missing-token",
  "missing-permission",
  "missing-tool",
  "other",
]);

export type Cause = typeof Cause.Type;

/** In order: a rate limit comes back as a 403 and a lost lease says nothing else, so they're read before permission and token. */
const patterns: ReadonlyArray<readonly [Cause, RegExp]> = [
  ["lost-lease", /^lost:|stopped sending heartbeats/i],
  [
    "rate-limit",
    /rate.?limit|secondary rate|abuse detection|too many requests|HTTP 429/i,
  ],
  [
    "missing-token",
    /couldn't get a github token|private key couldn't sign|bad credentials|HTTP 401|no (github )?token|token (is )?(missing|expired|invalid|revoked)|not logged in|requires authentication|A (worker|plugin|cli|dashboard) token can't do this/i,
  ],
  [
    "missing-permission",
    /resource not accessible|HTTP 403|permission denied|EACCES|insufficient (scope|permission)|must have (admin|write|push)|forbidden|not permitted|operation not permitted/i,
  ],
  [
    "missing-tool",
    /command not found|spawn \S+ ENOENT|executable file not found|not found in \$?PATH|isn't installed|is not installed|no such tool/i,
  ],
];

/** What a failure text says went wrong, as far as the rules can tell. */
export const classify = (text: string): Cause =>
  patterns.find(([, pattern]) => pattern.test(text))?.[0] ?? "other";

/** What the cause needs, for a held failure to name. */
export const missing: Readonly<Record<Cause, string>> = {
  "lost-lease": "a worker that stays connected",
  "rate-limit": "a quieter GitHub rate limit",
  "missing-token": "a token",
  "missing-permission": "a permission",
  "missing-tool": "a tool",
  other: "a cause",
};

const retryable = (cause: Cause) =>
  cause === "lost-lease" || cause === "rate-limit";

const parkable = (cause: Cause) =>
  cause === "missing-token" ||
  cause === "missing-permission" ||
  cause === "missing-tool";

/** Whether the run was fired by a failed run, so a heal itself. */
export const isHeal = (fired: Fired) =>
  Predicate.isTagged(fired, "Upkeep") && fired.event === "automation.failed";

/** What a retry replays: a firing that came from outside. A by-hand run or a trial has nothing to replay. */
export const replayable = (fired: Fired) =>
  !Predicate.isTagged(fired, "ByHand") && !Predicate.isTagged(fired, "TryIt");

export const Plan = Schema.Literals([
  "nothing",
  "retry",
  "park",
  "attach",
  "investigate",
]);

export type Plan = typeof Plan.Type;

export interface Facts {
  readonly cause: Cause;
  readonly fired: Fired;
  /** This firing has been retried before. */
  readonly retried: boolean;
  /** A failure for the same automation, repository and cause is open. */
  readonly open: boolean;
}

/**
 * What to do with a failed run. A heal, or a trial, gets nothing, so no heal
 * can trigger another. A retry happens once per firing. A park always parks
 * (the park may have lapsed) and the step holds a failure only when none is
 * open.
 */
export const decide = (facts: Facts): Plan => {
  if (isHeal(facts.fired) || Predicate.isTagged(facts.fired, "TryIt"))
    return "nothing";

  if (retryable(facts.cause) && replayable(facts.fired) && !facts.retried)
    return "retry";

  if (parkable(facts.cause)) return "park";

  return facts.open ? "attach" : "investigate";
};

/** The failure a held item and an open check are about, so the same one is never held twice. */
export const subjectOf = (input: {
  readonly automation: string;
  readonly repo?: string | undefined;
  readonly cause: Cause;
}) => `${input.automation}:${input.repo ?? "-"}:${input.cause}`;

const volatile: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:\/[\w.@+-]+){2,}/g, "<path>"],
  [/\b[a-z]+_[0-9A-Z]{26}\b/g, "<id>"],
  [/\d{4}-\d\d-\d\d[T ][\d:.]+Z?/g, "<time>"],
  [/\b[0-9a-f]{7,}\b/g, "<hex>"],
  [/\d+/g, "#"],
];

/**
 * What a failure says, with what changes between runs of it taken out (ids,
 * times, paths, numbers) and the step's own name dropped, so the same error
 * from several automations reads the same: its first line, lower-cased, minus
 * the leading `step:` when the line has more than two parts.
 */
export const signatureOf = (summary: string) => {
  const line =
    summary
      .split("\n")
      .map((each) => each.trim())
      .find((each) => each !== "") ?? "";

  const parts = line.split(": ");

  return volatile
    .reduce(
      (text, [pattern, stand]) => text.replace(pattern, stand),
      (parts.length > 2 ? parts.slice(1) : parts).join(": "),
    )
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
};

/**
 * The same error from one coordinator's automations, whichever ran it: a
 * failure held for it is attached to, not held again (release-17: 3h).
 */
export const signatureSubject = (input: {
  readonly coordinator: string;
  readonly cause: Cause;
  readonly signature: string;
}) => `${input.coordinator}:${input.cause}:${input.signature}`;

/** What a held failure for a parked automation is about, so Retry now on it knows which park to lift. */
export const parkSubject = (automation: string) => `heal-park:${automation}`;

/** The automation a `parkSubject` names, or none for any other subject. */
export const parkedAutomation = (subject: string | undefined) =>
  subject?.startsWith("heal-park:") === true
    ? subject.slice("heal-park:".length)
    : undefined;

/** What a held trial's result is about, so Push copies now on it knows which automation to run for real. */
export const pushNowSubject = (automation: string) => `push-now:${automation}`;

/** The automation a `pushNowSubject` names, or none for any other subject. */
export const pushNowAutomation = (subject: string | undefined) =>
  subject?.startsWith("push-now:") === true
    ? subject.slice("push-now:".length)
    : undefined;

/** FNV-1a, 32 bits: a short stable stand-in for a long key. */
const hash = (text: string) => {
  let value = 0x81_1c_9d_c5;

  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01_00_01_93);
  }

  return (value >>> 0).toString(36);
};

const encodeFired = Schema.encodeSync(Fired);

/** Which firing a run came from, so a retry is only ever made once per firing. */
export const firingKey = (automation: string, fired: Fired) =>
  `${automation}:${hash(JSON.stringify(encodeFired(fired)))}`;
