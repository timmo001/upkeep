/**
 * The gate, a pure module: whether a firing becomes a run. Every way of
 * queueing goes through it, by hand included, so a disabled or parked
 * automation is refused on every path and an echo of Upkeep's own push never
 * queues. A firing whose steps `bind` can't fill is refused `unbound` before
 * it reaches the gate.
 *
 * In order: off, then parked, then an own push are refused; a firing its
 * coalescing key matches a run that hasn't started and isn't held merges into
 * it (per head SHA, per release burst), before any deferring, so a night of
 * events makes one deferred run per key, and a newer release that merges into
 * a burst's run replaces the one it carries (`supersedes`); whatever its
 * coalescing, a schedule's firing also merges into a waiting run a schedule
 * fired that would do the same (`repeats`); a time the definition's `when`
 * doesn't allow is deferred to the next one it does (fixes may run overnight,
 * reads wait); a dependency run a push fired waits for an hour with no other
 * push, which merges into it and starts the hour again, and merges into a
 * schedule's sweep that's still waiting; a
 * release burst waits to gather; then backoff defers an automation that
 * keeps failing or firing (a machine's `first-party` update is never held
 * back for firing too often, only for failing: a pushed fix must go live, and
 * a review he answered settles at once, however many he answers in an hour);
 * anything else is queued. By hand and Try it are never merged, deferred or
 * backed off: he's there.
 *
 * A run can sit queued past the time it was let in, such as one for a machine
 * that was off all night, so `Runs.claim` asks about its `when` again.
 */
import type { Automation, Definition } from "@upkeep/api/automations/Schema";
import type { RepoSlug, RunId } from "@upkeep/api/ids";
import { bind, bindingsOf } from "@upkeep/api/runs/bind";
import {
  GateDecision,
  type Fired,
  type Park,
  type Refusal,
  type Run,
} from "@upkeep/api/runs/Schema";
import type { Bindings } from "@upkeep/api/steps";
import { compareVersions, type Version, versionOf } from "@upkeep/api/versions";
import { DateTime, Duration, Equal, Option, Predicate, Result } from "effect";
import type { WorkTime } from "./schedule.ts";

export interface GateInput {
  readonly automation: Automation;
  readonly fired: Fired;
  readonly parks: ReadonlyArray<Park>;
  /** Open runs of this automation, for coalescing. */
  readonly open: ReadonlyArray<Run>;
  /** Those of them a machine has claimed and kept, or let lapse. */
  readonly tried: ReadonlySet<RunId>;
  /** Runs Upkeep made that pushed, for telling its own echoes apart. */
  readonly pushedBy: ReadonlySet<RunId>;
  /** This automation's consecutive latest failures, newest first, for backoff. */
  readonly failures: ReadonlyArray<DateTime.Utc>;
  /** When this automation's runs were queued in the last hour, for backoff. */
  readonly queuedLastHour: ReadonlyArray<DateTime.Utc>;
  readonly now: DateTime.Utc;
  readonly workTime: WorkTime;
}

export type Gate = (input: GateInput) => GateDecision;

export const burstGather = Duration.minutes(30);

const backoffBase = Duration.minutes(5);
const backoffCap = Duration.hours(1);
const hourlyCap = 12;

const queued = GateDecision.cases.Queued.make({});

const refused = (reason: Refusal) =>
  GateDecision.cases.Refused.make({ reason });

/** The one repository the definition's steps name, when they name exactly one. */
const staticRepoOf = (definition: Definition): RepoSlug | undefined => {
  const repos = new Set(
    definition.steps.flatMap((step) =>
      "repo" in step && step.repo !== undefined ? [step.repo] : [],
    ),
  );

  return repos.size === 1 ? [...repos][0] : undefined;
};

/**
 * Whether every run of a definition reads every tracked repository, whatever
 * fired it, as Activity's do. Waiting runs for different repositories would do
 * the same work, so they fold into one, and only one of them works at a time
 * (`Sql.claim`), or runs side by side would log the same things twice.
 */
export const readsEverything = (definition: Definition) =>
  definition.steps.length > 0 &&
  definition.steps.every((step) => Predicate.isTagged(step, "activity"));

/**
 * What two firings must share to fold into one run, or nothing when this
 * coalescing never merges them. A `repo` key falls back to the repository the
 * definition's steps name when the firing has none, as a schedule's doesn't.
 */
export const coalesceKey = (
  definition: Definition,
  bindings: Bindings,
): string | undefined => {
  // No repository's slug, so it can't be mistaken for one
  if (readsEverything(definition)) return "*";

  switch (definition.coalesce) {
    case "none":
      return undefined;
    case "head-sha":
      return bindings.repo === undefined || bindings.sha === undefined
        ? undefined
        : `${bindings.repo}@${bindings.sha}`;
    case "release-burst":
      return bindings.repo;
    case "repo":
      return bindings.repo ?? staticRepoOf(definition);
  }
};

/** Whether a release is a prerelease: as GitHub marked it, else by its tag. */
const isPrerelease = (bindings: Bindings, version: Option.Option<Version>) =>
  Predicate.hasProperty(bindings.payload, "prerelease") &&
  Predicate.isBoolean(bindings.payload.prerelease)
    ? bindings.payload.prerelease
    : Option.isSome(version) && version.value.prerelease !== undefined;

/**
 * Whether a release merging into a gathering `release-burst` run replaces the
 * one it carries, so a burst rolls out its newest release. A stable release
 * beats a prerelease either way round; otherwise the higher version wins, or,
 * when either tag isn't a version, the later one. A release of another
 * package never replaces it.
 */
export const supersedes = (current: Bindings, incoming: Bindings) => {
  if (incoming.package !== current.package || incoming.version === undefined)
    return false;

  if (current.version === undefined) return true;

  const was = versionOf(current.version, true);
  const now = versionOf(incoming.version, true);
  const wasPre = isPrerelease(current, was);

  if (wasPre !== isPrerelease(incoming, now)) return wasPre;

  return Option.isSome(was) && Option.isSome(now)
    ? compareVersions(now.value, was.value) > 0
    : incoming.version !== current.version;
};

/** Whether a definition installs Upkeep's own published packages on a machine: a pushed fix is live only once it has run. */
export const isFirstParty = (definition: Definition) =>
  definition.steps.some(
    (step) =>
      Predicate.isTagged(step, "machine-stages") &&
      step.stage === "first-party",
  );

/**
 * Whether a definition rebases the branches that follow another: two of its
 * runs working on one repository race to push the same branch, so a run
 * waits in the queue until the one before it has ended (`Sql.claim`), where
 * coalescing, which only merges into a run still waiting, lets it queue
 * beside a running one.
 */
export const isSerial = (definition: Definition) =>
  definition.steps.some(
    (step) =>
      Predicate.isTagged(step, "drift") && step.parts.includes("branches"),
  );

/**
 * Whether a definition updates a repository's dependencies: two of its runs
 * working on one repository race to push, so a run waits while another with
 * the same coalescing key is working (`Sql.claim`). A sweep of every
 * repository has no key, so it neither waits nor holds one up.
 */
export const takesTurns = (definition: Definition) =>
  definition.steps.some((step) => Predicate.isTagged(step, "deps"));

/** How long a repository goes without a push before the run its pushes made starts. */
export const pushQuiet = Duration.hours(1);

/** The longest pushes put a run off, from the first that waits, so steady pushes can't for ever. */
export const pushQuietCap = Duration.hours(3);

/** A push to the default branch of a repository whose dependencies a run updates: several in an evening cost one run. */
export const waitsForQuiet = (definition: Definition, fired: Fired) =>
  takesTurns(definition) &&
  Predicate.isTagged(fired, "GitHub") &&
  fired.event === "push";

/** When that run may start, were this its repository's last push; `first` is when the first one waiting for it came. */
const afterQuiet = ({ automation, now, workTime }: GateInput, first = now) => {
  const at = DateTime.min(
    DateTime.addDuration(now, pushQuiet),
    DateTime.addDuration(first, pushQuietCap),
  );

  const { when } = automation.definition;

  return workTime.allows(when, at) ? at : workTime.next(when, at);
};

/**
 * Whether a serial run with this coalescing key overlaps one of those already
 * working: the same key, or no key, which is a sweep of every repository.
 */
export const overlaps = (
  key: string | null,
  working: ReadonlyArray<string | null>,
) => working.some((other) => key === null || other === null || other === key);

const later = (a: DateTime.Utc, b: DateTime.Utc) => DateTime.max(a, b);

/** Whether the user asked for this firing, by hand or to try it. */
export const wasWanted = (fired: Fired) =>
  Predicate.isTagged(fired, "ByHand") || Predicate.isTagged(fired, "TryIt");

/**
 * Whether a schedule's firing would only do what a waiting run a schedule also
 * fired will: the same steps on the same machine, preferring the same ones for
 * the same coordinator, and not one a machine has tried, which may have left
 * work behind.
 */
const repeats = ({ automation, fired, tried }: GateInput, run: Run) => {
  if (
    !Predicate.isTagged(fired, "Schedule") ||
    !Predicate.isTagged(run.fired, "Schedule") ||
    tried.has(run.id) ||
    run.machine !== automation.definition.machine ||
    // A run keeps these as they were when it was queued
    !Equal.equals(run.definition.prefer, automation.definition.prefer) ||
    run.definition.coordinator !== automation.definition.coordinator
  )
    return false;

  const steps = bind(automation.definition.steps, bindingsOf(fired));

  return Result.isSuccess(steps) && Equal.equals(run.steps, steps.success);
};

export const gate: Gate = (input) => {
  const { automation, fired, now } = input;
  const { definition } = automation;

  const wanted = wasWanted(fired);

  if (!automation.enabled) return refused("off");

  const repo = bindingsOf(fired).repo;

  if (
    repo !== undefined &&
    input.parks.some(
      (park) =>
        park.repo === repo &&
        (park.automation === undefined || park.automation === definition.id) &&
        (park.until === undefined || DateTime.isGreaterThan(park.until, now)),
    )
  )
    return refused("parked");

  if (
    Predicate.isTagged(fired, "GitHub") &&
    fired.event === "push" &&
    fired.madeBy !== undefined &&
    input.pushedBy.has(fired.madeBy)
  )
    return refused("own push");

  if (wanted) return queued;

  const key = coalesceKey(definition, bindingsOf(fired));

  const waiting = input.open
    .filter(
      (run) =>
        // A held run changes nothing, so the firing's work wouldn't be done
        !run.hold && (run.state === "queued" || run.state === "deferred"),
    )
    .toSorted(
      (a, b) =>
        DateTime.toEpochMillis(a.queuedAt) -
          DateTime.toEpochMillis(b.queuedAt) || a.id.localeCompare(b.id),
    );

  const quiet = waitsForQuiet(definition, fired);

  const mergeable =
    (key === undefined
      ? undefined
      : waiting.find((run) => coalesceKey(definition, run.bindings) === key)) ??
    waiting.find((run) => repeats(input, run)) ??
    // The night's sweep of every repository, still waiting, covers this one
    (quiet
      ? waiting.find((run) => Predicate.isTagged(run.fired, "Schedule"))
      : undefined);

  if (mergeable !== undefined)
    return GateDecision.cases.Merged.make({
      into: mergeable.id,
      // Another push starts the quiet again
      ...(quiet &&
        waitsForQuiet(definition, mergeable.fired) && {
          until: afterQuiet(input, mergeable.queuedAt),
        }),
    });

  const timeUntil = quiet
    ? afterQuiet(input)
    : input.workTime.allows(definition.when, now)
      ? undefined
      : input.workTime.next(definition.when, now);

  const gathered =
    definition.coalesce === "release-burst"
      ? later(DateTime.addDuration(now, burstGather), timeUntil ?? now)
      : timeUntil;

  const backoffs: Array<DateTime.Utc> = [];

  const [newestFailure] = input.failures;

  if (newestFailure !== undefined) {
    const doublings = Math.min(input.failures.length - 1, 20);

    const wait = Duration.min(
      Duration.times(backoffBase, 2 ** doublings),
      backoffCap,
    );

    backoffs.push(DateTime.addDuration(newestFailure, wait));
  }

  // His own answers settle at once, however many he gives in an hour
  const answered =
    Predicate.isTagged(fired, "Upkeep") && fired.event === "review.answered";

  if (
    !isFirstParty(definition) &&
    !answered &&
    input.queuedLastHour.length >= hourlyCap
  ) {
    const oldest = input.queuedLastHour.reduce((a, b) =>
      DateTime.isLessThan(b, a) ? b : a,
    );

    backoffs.push(DateTime.addDuration(oldest, Duration.hours(1)));
  }

  const backoff = backoffs
    .filter((until) => DateTime.isGreaterThan(until, now))
    .reduce<DateTime.Utc | undefined>(
      (best, until) => (best === undefined ? until : later(best, until)),
      undefined,
    );

  const until =
    gathered === undefined
      ? backoff
      : backoff === undefined
        ? gathered
        : later(gathered, backoff);

  return until === undefined
    ? queued
    : GateDecision.cases.Deferred.make({ until });
};
