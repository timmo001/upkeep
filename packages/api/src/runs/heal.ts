/**
 * The heal's rules, a pure module. A failed run emits `automation.failed`
 * with what `FailedRun` carries, and the `heal` automation's script check
 * classifies the failure text (`classify`) and decides (`decide`): a lost
 * lease or a rate limit is retried once; a rate limit after that waits for
 * the next firing until it has stopped several firings in a row, with no
 * clean run between them, over at least an hour and a quarter; a missing token, permission or tool,
 * or the App's token asking for less than the App grants, parks the
 * repository and holds a failure; a failure already open for the
 * same automation, repository and cause, or the same error from any of the
 * coordinator's automations or repositories, is attached to, not held again;
 * one an investigator was already sent since it happened is in hand;
 * anything else goes to an investigator. A heal never triggers a heal.
 */
import { Predicate, Schema } from "effect";
import { AutomationId, CoordinatorId, Instant, RunId } from "../ids.ts";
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
  /** When the automation last ran without failing, on any repository, while Upkeep still keeps the run. */
  cleanAt: Schema.optionalKey(Instant),
});

export interface FailedRun extends Schema.Schema.Type<typeof FailedRun> {}

export const Cause = Schema.Literals([
  "lost-lease",
  "rate-limit",
  "missing-token",
  "missing-permission",
  "narrow-token",
  "missing-tool",
  "no-repositories",
  "other",
]);

export type Cause = typeof Cause.Type;

/** What a sweep fails with when the list of tracked repositories is empty. */
export const noTrackedRepositories =
  "The list of repositories Upkeep follows is empty, so this sweep did nothing. Upkeep's coordinator is looking into it.";

/** In order: a rate limit comes back as a 403 and a lost lease says nothing else, so they're read before permission and token. An App token's 403 and the App's own refusal are read before the general token and permission rules, since each says whose permission it is. */
const patterns: ReadonlyArray<readonly [Cause, RegExp]> = [
  ["no-repositories", /list of repositories upkeep follows is empty/i],
  ["lost-lease", /^lost:|stopped sending heartbeats/i],
  [
    "rate-limit",
    /rate.?limit|secondary rate|abuse detection|too many requests|HTTP 429/i,
  ],
  ["missing-permission", /installation doesn't grant/i],
  ["narrow-token", /resource not accessible by integration/i],
  [
    "missing-token",
    /couldn't get a github token|private key couldn't sign|bad credentials|HTTP 401|no (github )?token|token (is )?(missing|expired|invalid|revoked)|not logged in|requires authentication/i,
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
  "narrow-token": "a wider token from Upkeep, not a permission from you",
  "missing-tool": "a tool",
  "no-repositories": "a tracked repository",
  other: "a cause",
};

/**
 * What the person does about a cause, once the failure is held. A permission
 * or token is theirs to give; the App's token asking for less than it could
 * is Upkeep's to fix, so it says there's nothing to approve on GitHub.
 */
export const nextStep = (cause: Cause, then: string) =>
  cause === "narrow-token"
    ? `Nothing to approve on GitHub: Upkeep's token for this request asked the App for fewer permissions than the request needs, and the App may already grant the rest. That is Upkeep's to fix; once it is, ${then}.`
    : `What's missing is ${missing[cause]}. Give it, then ${then}.`;

const retryable = (cause: Cause) =>
  cause === "lost-lease" || cause === "rate-limit";

/** A rate-limited firing a heal kept, by its firing's key and when it failed. */
export interface Limited {
  readonly firing: string;
  readonly at: number;
}

/** How long Upkeep keeps a finished run: with no clean run that recent, an older firing may have had one after it, so it no longer counts. */
const limitedFor = 7 * 24 * 60 * 60 * 1000;

/** How many firings a rate limit stops before it's held, not waited out. */
const limitedFirings = 3;

/** How long those firings must span: at least GitHub's hourly window and a quarter, so the limit outlasted a reset. */
const limitedOver = 75 * 60 * 1000;

/** How many firings of one streak are kept: its first, for the span, and the latest. */
const limitedKept = 20;

/**
 * The rate-limited firings in a row with this one: each firing once, as its
 * latest failure, and none from before the automation's last clean run
 * (`cleanAt`), which ends a streak. With no clean run Upkeep still keeps,
 * only those from the last `limitedFor` count. A slow schedule's firings
 * stay in the streak however far apart they are.
 */
export const limitedWith = (
  kept: ReadonlyArray<Limited>,
  next: Limited,
  cleanAt?: number,
): ReadonlyArray<Limited> => {
  const since = cleanAt ?? next.at - limitedFor;

  const streak = [
    ...kept.filter((each) => each.firing !== next.firing && each.at > since),
    next,
  ].toSorted((one, other) => one.at - other.at);

  const [first] = streak;

  return streak.length <= limitedKept || first === undefined
    ? streak
    : [first, ...streak.slice(-(limitedKept - 1))];
};

/** Whether a rate limit has stopped several firings in a row over at least an hour and a quarter, so it outlasted a reset and is no longer waited out. */
export const persists = (limited: ReadonlyArray<Limited>) => {
  if (limited.length < limitedFirings) return false;

  const times = limited.map((each) => each.at);

  return Math.max(...times) - Math.min(...times) >= limitedOver;
};

const parkable = (cause: Cause) =>
  cause === "missing-token" ||
  cause === "missing-permission" ||
  cause === "narrow-token" ||
  cause === "missing-tool" ||
  cause === "no-repositories";

/** Whether the run was fired by a failed run, so a heal itself. */
export const isHeal = (fired: Fired) =>
  Predicate.isTagged(fired, "Upkeep") && fired.event === "automation.failed";

/** What a retry replays: a firing that came from outside. A by-hand run or a trial has nothing to replay. */
export const replayable = (fired: Fired) =>
  !Predicate.isTagged(fired, "ByHand") && !Predicate.isTagged(fired, "TryIt");

export const Plan = Schema.Literals([
  "nothing",
  "retry",
  "wait",
  "park",
  "attach",
  "in-hand",
  "investigate",
]);

export type Plan = typeof Plan.Type;

export interface Facts {
  readonly cause: Cause;
  readonly fired: Fired;
  /** This firing has been retried before. */
  readonly retried: boolean;
  /** A rate limit has stopped several firings in a row over at least an hour and a quarter (`persists`). */
  readonly limitPersists: boolean;
  /** A failure for the same automation, repository and cause is open. */
  readonly open: boolean;
  /** An investigator was sent the same failure after this one happened, so it has it already. */
  readonly inHand: boolean;
}

/**
 * What to do with a failed run. A heal, or a trial, gets nothing, so no heal
 * can trigger another. A retry happens once per firing. A rate limit after
 * its retry waits for the next firing, which comes after GitHub's reset,
 * until it persists across several firings in a row. A park always parks (the park
 * may have lapsed) and the step holds a failure only when none is open. One
 * failure gets one investigator: a repeat while one is open is attached to
 * it, and one an investigator already took since is in hand.
 */
export const decide = (facts: Facts): Plan => {
  if (isHeal(facts.fired) || Predicate.isTagged(facts.fired, "TryIt"))
    return "nothing";

  if (retryable(facts.cause) && replayable(facts.fired) && !facts.retried)
    return "retry";

  if (facts.cause === "rate-limit" && !facts.limitPersists) return "wait";

  if (parkable(facts.cause)) return "park";

  if (facts.open) return "attach";

  return facts.inHand ? "in-hand" : "investigate";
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
  [/\b(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/g, "<hex>"],
  [/\d+/g, "#"],
];

/** How much of a failure's text a park keeps, and a signature reads. */
const reasonLimit = 280;

/** `<step>: ` at the front of a step's summary: a lower-case kebab id and nothing else. */
const stepPrefix = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*: (?=\S)/;

/** Where a summary joins one step's text to the next: `; ` before another `<step>: `. */
const stepBreak = /; (?=[a-z][a-z0-9]*(?:-[a-z0-9]+)*: )/;

/** `<what> gave no result: `, how a step that ran a command says it printed nothing usable. */
const noResult = /^[^:\n]*\bgave no result: /;

/** `exited with 127: ` or `step exited with code 1`, the exit status a step adds and a run's own failure shares. */
const exitedWith =
  /^(?:step )?exited with (?:code )?\d+(?:, printing nothing)?:? ?/i;

/** A line that says what went wrong, rather than which step or command it came from. */
const errorish =
  /[a-z]*error\b|\bE[A-Z]{3,}\b|exception|unrecogni[sz]ed|unknown|unexpected|invalid|not found|no such|cannot|can't|couldn't|could not|failed|denied|refused|forbidden|fatal|panic|time[sd]? ?out|unauthori[sz]ed|missing|unsupported|not (?:a|an|installed|supported|allowed)/i;

const normalise = (text: string) =>
  volatile
    .reduce((left, [pattern, stand]) => left.replace(pattern, stand), text)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);

/**
 * What a failure says, with what changes between runs of it taken out (ids,
 * times, paths, hashes, numbers) and what its own wrapper adds dropped (the
 * step's name, `<what> gave no result:` and the exit status), so the same
 * error from several automations reads the same. It keys on the first line
 * that says what went wrong (stderr's error line, ENOENT, a TypeError), not
 * only the first line, and falls back to the first line when none does.
 */
export const signatureOf = (summary: string) => {
  const unwrapped = summary
    .slice(0, reasonLimit)
    .split("\n")
    .flatMap((line, row) =>
      line
        .trim()
        .split(stepBreak)
        .map((part, index) =>
          (index > 0 || row === 0 ? part.replace(stepPrefix, "") : part).trim(),
        ),
    )
    .filter((line) => line !== "");

  const lines = unwrapped
    .map((line) => line.replace(noResult, "").replace(exitedWith, "").trim())
    .filter((line) => line !== "");

  return normalise(
    lines.find((line) => errorish.test(line)) ?? lines[0] ?? unwrapped[0] ?? "",
  );
};

/**
 * The same error from one coordinator's automations, whichever ran it and
 * whichever repository it was for: a failure held for it is attached to, not
 * held again (release-17: 3h). An empty tracked list is one setting for
 * every coordinator, so it's one failure for all of them.
 */
export const signatureSubject = (input: {
  readonly coordinator: string;
  readonly cause: Cause;
  readonly signature: string;
}) =>
  input.cause === "no-repositories"
    ? input.cause
    : `${input.coordinator}:${input.cause}:${input.signature}`;

/** What a park records as its reason: the cause and the failure's text, so the park can be matched to the decision about it. */
export const parkReason = (cause: Cause, summary: string) =>
  `${cause}: ${summary.slice(0, reasonLimit)}`;

/** The cause and signature a park's reason came from, which a decision about the same error shares. */
export const parkedCause = (reason: string) => {
  const split = reason.indexOf(": ");

  return split < 0
    ? undefined
    : `${reason.slice(0, split)}:${signatureOf(reason.slice(split + 2))}`;
};

/** What a held failure for parked automations is about: the one cause, so Retry now on it knows which parks to lift. */
export const parkSubject = (sameError: string) => `heal-park:${sameError}`;

/** The cause and signature a `parkSubject` names, as `parkedCause` reads them from a park, or none for any other subject. */
export const parkSubjectCause = (subject: string | undefined) => {
  if (subject?.startsWith("heal-park:") !== true) return undefined;

  const [, ...rest] = subject.slice("heal-park:".length).split(":");

  return rest.length === 0 ? undefined : rest.join(":");
};

/** One failed run a decision covers. */
export interface Covered {
  readonly run: string;
  readonly automation: string;
  readonly title: string;
  readonly repo?: string;
}

const coverLimit = 50;

/** The runs a decision covers with this one added: the same automation and repository counts once, as its latest run. */
export const cover = (
  covered: ReadonlyArray<Covered>,
  next: Covered,
): ReadonlyArray<Covered> =>
  [
    ...covered.filter(
      (each) => each.automation !== next.automation || each.repo !== next.repo,
    ),
    next,
  ].slice(-coverLimit);

const where = (repo: string | undefined) =>
  repo === undefined ? "" : ` on ${repo}`;

/** The title of the one decision about a cause that stops several automations. */
export const coveredTitle = (cause: Cause, covered: ReadonlyArray<Covered>) => {
  const [only] = covered;

  return covered.length === 1 && only !== undefined
    ? `${only.title} can't run${where(only.repo)}: it needs ${missing[cause]}`
    : `${covered.length} automations can't run: they need ${missing[cause]}`;
};

/** Every repository and run the decision covers, one to a line. */
export const coveredLines = (covered: ReadonlyArray<Covered>) =>
  covered.map((each) => `- ${each.title}${where(each.repo)} (${each.run})`);

/** A skill change's subject: the one prefix the dashboard files a held item under Skills by, whichever step held it. */
export const skillsSubject = (name: string) => `skills:${name}`;

/** Whether a held item's subject says it's a skill change. */
export const isSkillsSubject = (subject: string | undefined) =>
  subject?.startsWith("skills:") === true;

/** What a held trial's result is about, so Push copies now on it knows which automation to run for real. It's a skill change, so it stays under Skills. */
export const pushNowSubject = (automation: string) =>
  skillsSubject(`push-now:${automation}`);

/** The automation a `pushNowSubject` names, or none for any other subject. */
export const pushNowAutomation = (subject: string | undefined) =>
  subject?.startsWith("skills:push-now:") === true
    ? subject.slice("skills:push-now:".length)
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

/** Which firing a run came from, so a retry is only ever made once per firing. A by-hand run carries nothing that tells two apart, so each is its own firing, by its run. */
export const firingKey = (automation: string, fired: Fired, run: string) =>
  Predicate.isTagged(fired, "ByHand")
    ? `${automation}:by-hand:${run}`
    : `${automation}:${hash(JSON.stringify(encodeFired(fired)))}`;
