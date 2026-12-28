/**
 * Open Dependabot alerts that have a fix. Over every tracked repository,
 * `act` emits one `alerts.found` event per repository and starts no agent.
 * For one repository (that event, or by hand), the alerts are read again and
 * become one finding for the `agent` step.
 *
 * A repository is left out while a change or a question about it from
 * `alerts` or `deps` is waiting, and when the same alerts were tried already.
 * Naming it by hand skips the second guard only.
 */
import {
  GitHub,
  GitHubHttpError,
  isRateLimited,
  type GitHubError,
} from "@timmo001/effect-gh";
import type { Held as HeldItem } from "@upkeep/api/held/Schema";
import { Service as Held } from "@upkeep/api/held/Service";
import { AutomationId, RunId, type RepoSlug } from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import type { Fired } from "@upkeep/api/runs/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import {
  defineStep,
  StepFailed,
  type Finding,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schema,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { Checkouts } from "../../checkouts/Checkouts.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { DepsConfig, sectionKey } from "../deps/config.ts";
import { openDependabotAlerts } from "../deps/dependabot.ts";
import { Host } from "../deps/Host.ts";
import {
  commandsFor,
  failureOf,
  firedRepo,
  readRepository,
  sameRepo,
  stepFailed,
  targets,
  unparked,
} from "../deps/shared.ts";
import { Alert, findingOf, fixable, triedKeys } from "./findings.ts";

const id = "alerts";

/** How long the same alerts aren't tried again, unless the change was turned down. */
const triedFor = 7 * 24 * 60 * 60 * 1000;

const Tried = Schema.Struct({
  alerts: Schema.Array(Schema.String),
  at: Schema.Number,
  run: RunId,
});

const triedKey = (repo: string) => `tried:${repo.toLowerCase()}`;

/** The result on a finished run's last Log entry. */
const decodeEnd = Schema.decodeUnknownOption(
  Schema.Struct({ result: Schema.String }),
);

const decodeSettling = Schema.decodeUnknownOption(
  Schema.Struct({ held: Schema.String }),
);

interface Read {
  readonly repo: RepoSlug;
  readonly alerts: ReadonlyArray<Alert>;
}

/** Alerts turned off, or a login that can't see them: not a failed read. */
const refused = (error: GitHubError) =>
  error instanceof GitHubHttpError &&
  error.status === 403 &&
  !isRateLimited(error);

const alertsOf = Effect.fnUntraced(function* (repo: RepoSlug) {
  const host = yield* Host;
  const client = yield* host.user;

  const pages = yield* openDependabotAlerts(repo, Alert).pipe(
    Effect.provideService(GitHub, client),
    Effect.catchIf(refused, (error) =>
      host.log
        .warn(`${repo}: couldn't read its Dependabot alerts: ${error.message}`)
        .pipe(Effect.as<ReadonlyArray<ReadonlyArray<Alert>>>([])),
    ),
    Effect.mapError((error) => host.failure(id, error)),
  );

  return pages.flat();
});

/** Every tracked repository's alerts, failing only when none could be read. */
const readAll = Effect.fnUntraced(function* (context: StepContext) {
  const host = yield* Host;
  const repos = yield* unparked(yield* host.tracked, context.automation);
  const failed: Array<StepFailed> = [];

  const read = yield* Effect.forEach(
    repos,
    (repo) =>
      Effect.gen(function* () {
        const info = yield* readRepository(id, repo);

        if (info.archived || info.fork) {
          yield* host.log.info(
            `${repo}: skipped, ${info.archived ? "archived" : "a fork"}`,
          );

          return Option.none<Read>();
        }

        return Option.some<Read>({ repo, alerts: yield* alertsOf(repo) });
      }).pipe(
        Effect.catch((error) => {
          failed.push(error);

          return host.log
            .warn(`${repo}: couldn't read it: ${error.message}`)
            .pipe(Effect.as(Option.none<Read>()));
        }),
      ),
    { concurrency: 4 },
  );

  const found = read.flatMap(Option.toArray);

  if (found.length === 0 && failed[0] !== undefined)
    return yield* stepFailed(
      id,
      `Couldn't read any repository: ${failed[0].message}`,
      failed.some((error) => error.transient),
    );

  const quiet = found.filter((each) => each.alerts.length === 0).length;

  if (quiet > 0)
    yield* host.log.info(
      `${quiet} ${quiet === 1 ? "repository has" : "repositories have"} no open alerts`,
    );

  return found;
});

const readOne = Effect.fnUntraced(function* (
  named: RepoSlug,
  context: StepContext,
  fired: Fired,
) {
  const found = yield* targets({
    step: id,
    repo: named,
    automation: context.automation,
    fired,
  });

  return yield* Effect.forEach(found, ({ repo }) =>
    alertsOf(repo).pipe(Effect.map((alerts): Read => ({ repo, alerts }))),
  );
});

/** Whether a run is still going, or ended having had its try. */
const counts = Effect.fnUntraced(function* (run: RunId) {
  const runs = yield* Runs;
  const log = yield* Log;

  const going = yield* runs.get({ run }).pipe(
    Effect.as(true),
    Effect.catchTag("RunNotFound", () => Effect.succeed(false)),
  );

  if (going) return true;

  const { entries } = yield* log.read({ run, kinds: ["run"], limit: 100 });

  return entries.some((entry) =>
    Option.exists(
      decodeEnd(entry.data),
      ({ result }) => !["failed", "cancelled", "interrupted"].includes(result),
    ),
  );
});

/** Dropped, answered to leave it, or dismissed: an agent's own withdrawal says why it pulled back. */
const turnedDown = (item: HeldItem) =>
  item.state === "answered"
    ? item.answer?.choice === "drop" || item.answer?.choice === "leave"
    : item.state === "withdrawn" && item.pulledBack === undefined;

/** The repositories with something to fix that no guard leaves out. */
const guarded = Effect.fnUntraced(function* (
  found: ReadonlyArray<Read>,
  context: StepContext,
  byHand: boolean,
) {
  const host = yield* Host;
  const held = yield* Held;
  const runs = yield* Runs;
  const state = yield* StepState;
  const wanted: Array<Read> = [];

  for (const each of found) {
    if (each.alerts.some(fixable)) wanted.push(each);
    else if (each.alerts.length > 0)
      yield* host.log.info(
        `${each.repo}: left out, no fix yet for its ${each.alerts.length === 1 ? "alert" : `${each.alerts.length} alerts`} (${[...new Set(each.alerts.map((alert) => alert.security_vulnerability.package.name))].join(", ")})`,
      );
  }

  if (wanted.length === 0) return wanted;

  const items = yield* held.list({
    kinds: ["review", "decision"],
    states: ["open", "answered", "withdrawn"],
    area: "all",
  });

  // An answered review still waits while its change is being landed
  const settling = new Set(
    (yield* runs.list({
      automation: AutomationId.make("review-settle"),
    })).flatMap((run) =>
      Option.toArray(
        Option.map(decodeSettling(run.bindings.payload), (each) => each.held),
      ),
    ),
  );

  const own = `agent:${context.automation}:`;
  const now = yield* Clock.currentTimeMillis;
  const left: Array<Read> = [];

  for (const each of wanted) {
    const about = items.filter(
      (item) =>
        item.about.repo !== undefined && sameRepo(item.about.repo, each.repo),
    );

    const waiting = about.find(
      (item) =>
        (item.about.subject?.startsWith(own) === true ||
          item.about.subject?.startsWith("agent:deps:") === true) &&
        (item.state === "open" ||
          (item.state === "answered" && settling.has(item.id))),
    );

    if (waiting !== undefined) {
      yield* host.log.info(
        `${each.repo}: left out, still waiting on ${waiting.title}`,
      );

      continue;
    }

    const tried = byHand
      ? Option.none()
      : yield* state.find(triedKey(each.repo), Tried);

    if (
      Option.isSome(tried) &&
      // A run taken up again reads what it recorded itself
      tried.value.value.run !== context.run &&
      triedKeys(findingOf(each.repo, each.alerts, [])).every((key) =>
        tried.value.value.alerts.includes(key),
      )
    ) {
      const { value: last, updatedAt } = tried.value;

      // Both times are the server's
      const latest = about
        .filter(
          (item) =>
            item.about.subject?.startsWith(own) === true &&
            DateTime.toEpochMillis(item.createdAt) >=
              DateTime.toEpochMillis(updatedAt),
        )
        .sort(
          (a, b) =>
            DateTime.toEpochMillis(b.createdAt) -
            DateTime.toEpochMillis(a.createdAt),
        )[0];

      if (latest !== undefined && turnedDown(latest)) {
        yield* host.log.info(
          `${each.repo}: left out, you turned down the fix for these alerts`,
        );

        continue;
      }

      if (now - last.at < triedFor && (yield* counts(last.run))) {
        yield* host.log.info(
          `${each.repo}: left out, these alerts were tried on ${DateTime.formatIsoDate(DateTime.makeUnsafe(last.at))}`,
        );

        continue;
      }
    }

    left.push(each);
  }

  return left;
});

/** The checks `deps` runs on the repository's changes, from the same settings. */
const checksOf = Effect.fnUntraced(function* (repo: RepoSlug, run: RunId) {
  const host = yield* Host;
  const checkouts = yield* Checkouts;
  const config = yield* host.section(sectionKey, DepsConfig);

  if (config.checks[repo] !== undefined) return config.checks[repo];

  return yield* Effect.scoped(
    checkouts
      .worktree({ repo, name: id, run })
      .pipe(
        Effect.flatMap((worktree) => commandsFor(undefined, worktree.path)),
      ),
  ).pipe(Effect.mapError(failureOf(id, repo)));
});

const namedBy = (input: StepInput<"alerts">, fired: Fired) =>
  input.repo ?? firedRepo(fired);

export const check = Effect.fn("alerts.check")(function* (
  input: StepInput<"alerts">,
  context: StepContext,
) {
  const { fired } = (yield* CurrentRun).run;
  const named = namedBy(input, fired);

  const left = yield* guarded(
    named === undefined
      ? yield* readAll(context)
      : yield* readOne(named, context, fired),
    context,
    named !== undefined && Predicate.isTagged(fired, "ByHand"),
  );

  return yield* Effect.forEach(left, ({ repo, alerts }) =>
    (named === undefined
      ? Effect.succeed<ReadonlyArray<string>>([])
      : checksOf(repo, context.run)
    ).pipe(Effect.map((checks) => findingOf(repo, alerts, checks))),
  );
});

/** The sweep: one `alerts.found` event per repository, or under `hold` only saying which. */
const send = Effect.fnUntraced(function* (
  findings: ReadonlyArray<Finding>,
  context: StepContext,
) {
  const host = yield* Host;
  const runs = yield* Runs;
  const sent: Array<string> = [];

  for (const finding of findings) {
    if (finding.repo === undefined) continue;

    if (context.hold) {
      yield* host.log.info(`Would start a run for ${finding.summary}`);
    } else {
      const queued = yield* runs.emit({
        event: "alerts.found",
        repo: finding.repo,
        payload: {},
      });

      if (
        queued.every((each) => Predicate.isTagged(each.decision, "Refused"))
      ) {
        yield* host.log.warn(
          `Nothing took ${finding.repo}: no automation fires on alerts.found, or its gate refused`,
        );

        continue;
      }

      yield* host.log.info(`Started a run for ${finding.summary}`);
    }

    sent.push(finding.repo);
  }

  return {
    outcome: "done",
    summary:
      sent.length === 0
        ? "No repository's alerts were sent on"
        : `${context.hold ? "Would start" : "Started"} a run for ${sent.join(", ")}`,
    findings: [],
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const act = Effect.fn("alerts.act")(function* (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"alerts">,
  context: StepContext,
) {
  const { fired } = (yield* CurrentRun).run;

  if (namedBy(input, fired) === undefined)
    return yield* send(findings, context);

  const state = yield* StepState;
  const at = yield* Clock.currentTimeMillis;

  if (!context.hold)
    for (const finding of findings) {
      if (finding.repo === undefined) continue;

      const before = yield* state.get(triedKey(finding.repo), Tried);

      // A run taken up again keeps its first write: the server stamps each
      // one, and what the run already held would read as older than a second
      if (Option.isSome(before) && before.value.run === context.run) continue;

      yield* state.set(triedKey(finding.repo), Tried, {
        alerts: triedKeys(finding),
        at,
        run: context.run,
      });
    }

  return {
    outcome: "done",
    summary: findings.map((finding) => finding.summary).join("; "),
    findings,
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "alerts",
  | Host
  | Held
  | Runs
  | Log
  | Checkouts
  | StepState
  | CurrentRun
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
>({ id, check, act });
