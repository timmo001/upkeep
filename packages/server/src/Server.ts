/**
 * The Upkeep server: the HTTP API workers and the CLI talk to, the dashboard,
 * the scheduler that queues jobs on their cron, the sweep that fails runs
 * whose worker went quiet, the one that unparks jobs once their triage issue
 * is resolved, the one that queues heals held back by the heal limit, the one
 * that prunes old runs, and the pull of GitHub's events from their queue.
 */
import { BunHttpServer } from "@effect/platform-bun";
import {
  decodePushSubscription,
  decodePushUnsubscribe,
  pushRoutes as groundworkPushRoutes,
} from "@timmo001/groundwork-pwa/push";
import {
  fileResponse,
  isPwaFile,
  versionGuard as guardVersion,
} from "@timmo001/groundwork-pwa/server";
import {
  Api,
  Catalogue,
  Channel,
  Domain,
  EventJobs,
  type Reports,
} from "@upkeep/api";
import { renderReportHtml, reportFileName } from "@upkeep/report-page";
import * as Releases from "@upkeep/api/releases";
import { bundleDashboard } from "@upkeep/dashboard/bundle" with { type: "macro" };
import {
  Clock,
  Config,
  Cron,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  PubSub,
  Redacted,
  Result,
  Schedule,
  Schema,
  Stream,
  Struct,
} from "effect";
import {
  FetchHttpClient,
  HttpMiddleware,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api";
import { Addresses } from "./Addresses";
import * as Backups from "./Backups";
import { Bot } from "./Bot";
import { captureTask } from "./Capture";
import { Chat, Chats } from "./Chat";
import { OpenCodes } from "./OpenCodes";
import { Events } from "./Events";
import { framing } from "./Framing";
import { GitHubApp } from "./GitHubApp";
import { Inbox } from "./Inbox";
import { Issues } from "./Issues";
import { JobSessions, sweeper as jobSessionSweeper } from "./JobSessions";
import * as Machines from "./Machines";
import { Moves } from "./Moves";
import { Pairing, originOf } from "./Pairing";
import { Push } from "./Push";
import { PushNotifier } from "./PushNotifier";
import { Restart } from "./Restart";
import * as RunStates from "./RunStates";
import { Store, promptKey, type NewRun, workerLiveMs } from "./Store";
import * as TakeOn from "./TakeOn";
import { Tokens } from "./Tokens";
import { Qmd } from "./Qmd";
import { Triage } from "./Triage";
import { version } from "./Version";

/** How long a running run can go without a heartbeat before it's lost. */
export const lostAfter = Duration.minutes(10);

/** The longest a worker is held waiting for work or a cancel. */
const longestWait = 120;

/**
 * Wait up to `seconds` for a change that `matches`, then run `next`, as many
 * times as it says to go on. Only the waiting is timed, so `next`, which may
 * take a run, is never cut off with its result lost.
 */
const held = Effect.fnUntraced(function* <A, E>(
  changes: PubSub.Subscription<Domain.StateChange>,
  seconds: number,
  matches: (change: Domain.StateChange) => boolean,
  next: Effect.Effect<Option.Option<A>, E>,
) {
  const deadline =
    (yield* Clock.currentTimeMillis) +
    Math.min(Math.max(seconds, 0), longestWait) * 1000;

  for (;;) {
    const left = deadline - (yield* Clock.currentTimeMillis);

    if (left <= 0) return Option.none<A>();

    const change = yield* PubSub.take(changes).pipe(
      Effect.repeat({ until: matches }),
      Effect.timeoutOption(Duration.millis(left)),
    );

    if (Option.isNone(change)) return Option.none<A>();

    const done = yield* Effect.uninterruptible(next);

    if (Option.isSome(done)) return done;
  }
});

const defaultRuns = 50;

const defaultTimelineGroups = 50;

const defaultLogLines = Api.maxLogLines;

/** A requested count, between 1 and `max`. */
const bounded = (limit: number | undefined, fallback: number, max: number) =>
  Math.min(Math.max(limit ?? fallback, 1), max);

const isRunState = Schema.is(Domain.RunState);

/** The run states a comma-separated list names, leaving out any unknown. */
const runStates = (list: string | undefined) =>
  list === undefined ? undefined : list.split(",").filter(isRunState);

const AdminAuthorizationLayer = Layer.effect(
  Api.AdminAuthorization,
  Effect.gen(function* () {
    const tokens = yield* Tokens;

    return Api.AdminAuthorization.of({
      bearer: Effect.fn(function* (httpEffect, { credential }) {
        const admin = yield* tokens
          .authenticate("admin", credential)
          .pipe(Effect.orDie);

        if (Option.isNone(admin)) {
          return yield* new Api.Unauthorized({
            message: "Missing or unknown admin token",
          });
        }

        return yield* Effect.provideService(httpEffect, Api.CurrentAdmin, {
          name: admin.value,
        });
      }),
    });
  }),
);

const WorkerAuthorizationLayer = Layer.effect(
  Api.WorkerAuthorization,
  Effect.gen(function* () {
    const tokens = yield* Tokens;
    const addresses = yield* Addresses;

    return Api.WorkerAuthorization.of({
      bearer: Effect.fn(function* (httpEffect, { credential }) {
        const worker = yield* tokens
          .authenticate("worker", credential)
          .pipe(Effect.orDie);

        if (Option.isNone(worker)) {
          return yield* new Api.Unauthorized({
            message: "Missing or unknown worker token",
          });
        }

        const request = yield* HttpServerRequest.HttpServerRequest;

        if (Option.isSome(request.remoteAddress))
          yield* addresses.seen(worker.value, request.remoteAddress.value);

        return yield* Effect.provideService(httpEffect, Api.CurrentWorker, {
          name: worker.value,
        });
      }),
    });
  }),
);

const findJob = (id: string) =>
  Option.fromNullishOr(Catalogue.jobs.find((job) => job.id === id));

/** How many heals a job can have for one target in any 24 hours. */
const healsPerDay = Config.Int("UPKEEP_HEALS_PER_DAY").pipe(
  Config.withDefault(3),
);

/**
 * The repository a run of a job is narrowed to, as the server tracks it: the
 * job has to work on repositories, and the repository has to be tracked for
 * it (or at all, for watch).
 */
const scopeTo = Effect.fn("scopeTo")(function* (
  store: Store["Service"],
  job: Domain.Job,
  repo: string,
) {
  if (!Catalogue.scopable(job)) {
    return yield* new Api.RepoNotScopable({
      id: job.id,
      repo,
      reason: "it doesn't work on repositories",
    });
  }

  const found = (yield* store.repos().pipe(Effect.orDie)).find(
    (tracked) => tracked.repo.toLowerCase() === repo.toLowerCase(),
  );

  const needs = Catalogue.trackingJob(job);

  if (found === undefined || (needs !== null && !found.jobs.includes(needs))) {
    return yield* new Api.RepoNotScopable({
      id: job.id,
      repo,
      reason:
        found === undefined
          ? "it isn't tracked"
          : `it isn't tracked for ${needs}`,
    });
  }

  return found.repo;
});

/** Queue a run and log it, so the server's log shows what it started. */
const queue = Effect.fn("queue")(function* (run: NewRun) {
  const store = yield* Store;

  // A job that's been removed or renamed has no worker to run it, as a heal
  // of one of its failures could still ask for
  if (Option.isNone(findJob(run.job))) {
    yield* Effect.logWarning(`Skipped ${run.job}: it's no longer a job`);

    return Option.none<Domain.Run>();
  }

  // A parked or paused job is only run by hand until it's let go again.
  if (run.trigger !== "manual") {
    const parked = yield* store.parked();
    const paused = yield* store.paused();

    const held = (job: string) =>
      paused.has(job) ? "paused" : parked.has(job) ? "parked" : null;

    const why = held(run.job) ?? (run.heal ? held(run.heal.job) : null);

    if (why !== null) {
      // A release would otherwise be lost, so it waits for the job
      if (
        (run.trigger === "release" || run.trigger === "event") &&
        run.release !== null &&
        !run.heal
      ) {
        yield* store.hold(run.job, run.release);
        yield* Effect.logInfo(
          `Held ${run.job} for ${run.release.repo}@${run.release.tag}: ${why}`,
        );
      } else yield* Effect.logInfo(`Skipped ${run.job}: ${why}`);

      return Option.none<Domain.Run>();
    }
  }

  // A run for every repository of a job that fans out goes as a batch, one
  // run for each repository tracked for it. A heal's retry runs as the run it
  // retries did.
  const job = Option.getOrNull(findJob(run.job));

  if (
    job?.fanOut === true &&
    (run.repo ?? null) === null &&
    run.release === null &&
    (run.command ?? null) === null &&
    run.heal === undefined &&
    run.trigger !== "heal"
  ) {
    const needs = Catalogue.trackingJob(job);

    const repos = (yield* store.repos())
      .filter((tracked) => needs === null || tracked.jobs.includes(needs))
      .map((tracked) => tracked.repo);

    const batch = yield* store.queueBatch(run, repos);
    const [first] = batch;

    if (first !== undefined) {
      yield* Effect.logInfo(
        `Queued ${run.job} for ${batch.length} repositories, one run each`,
      ).pipe(
        Effect.annotateLogs({
          batch: first.batch ?? "",
          trigger: run.trigger,
        }),
      );

      return Option.some(first);
    }
  }

  const queued = yield* store.queueRun(run);

  yield* Effect.logInfo(`Queued ${queued.job}`).pipe(
    Effect.annotateLogs({
      run: queued.id,
      trigger: queued.trigger,
      release:
        queued.release === null
          ? ""
          : `${queued.release.repo}@${queued.release.tag}`,
      repo: queued.repo ?? "",
      heals: queued.heal?.of ?? "",
    }),
  );

  return Option.some(queued);
});

/**
 * Record the latest releases of the repositories tracked for the releases
 * job, and queue every job that runs on releases for each new one. A release
 * seen before, from the releases job or an event, queues nothing, so the two
 * never queue the same release twice, even when one reports its tag with a
 * leading `v` and the other without. Returns the runs queued.
 */
const queueReleases = Effect.fn("queueReleases")(function* (
  releases: ReadonlyArray<Domain.Release>,
  trigger: Domain.Trigger,
) {
  const store = yield* Store;

  // Only the releases of repositories tracked for it count, whatever a worker
  // or event sends.
  const tracked = new Set(
    (yield* store.repos())
      .filter((repo) => repo.jobs.includes(Catalogue.releases.id))
      .map((repo) => repo.repo.toLowerCase()),
  );

  const changed = yield* store.recordReleases(
    releases.filter((release) => tracked.has(release.repo.toLowerCase())),
  );

  const onRelease = Catalogue.jobs.filter((job) => job.onRelease);

  const queued = yield* Effect.forEach(
    changed.flatMap((release) =>
      onRelease.map((job) => ({ job: job.id, trigger, release })),
    ),
    queue,
  );

  return queued.flatMap(Option.toArray);
});

/** The workers that asked for work in the last half hour, which machine jobs run on. */
const liveWorkers = Effect.fn("liveWorkers")(function* () {
  const store = yield* Store;

  const since = (yield* Clock.currentTimeMillis) - workerLiveMs;

  return (yield* store.agents()).filter((worker) => worker.at >= since);
});

/**
 * Queue a machine job on each live worker that runs it, returning the first
 * run queued. A job held by a pause or park is skipped as usual.
 */
const queueMachine = Effect.fn("queueMachine")(function* (
  job: Domain.Job,
  trigger: Domain.Trigger,
) {
  const queued: Array<Domain.Run> = [];

  for (const worker of yield* liveWorkers()) {
    if (!Catalogue.runsOn(job, worker.machine)) continue;

    const run = yield* queue({
      job: job.id,
      trigger,
      release: null,
      command: { kind: "machine", worker: worker.worker },
    });

    if (Option.isSome(run)) queued.push(run.value);
  }

  return Option.fromNullishOr(queued[0]);
});

/** Whether a heal of `healing` covers a failure of `target`. */
const covers = (healing: Domain.Target, target: Domain.Target) => {
  if (healing.kind === "upkeep" || target.kind === "upkeep")
    return healing.kind === target.kind;

  const repos = new Set(
    Domain.targetRepos(healing).map((repo) => repo.toLowerCase()),
  );

  return Domain.targetRepos(target).every((repo) =>
    repos.has(repo.toLowerCase()),
  );
};

/** How long a machine job can keep failing on a worker before it needs you. */
const machineStuckAfter = Duration.hours(3);

/** The entry for a machine job that keeps failing on one worker. */
const machineStuckKey = (job: string, worker: string) =>
  `needs:machine:${job}:${worker}`;

/** The Attention page's actions on an item, whose outcome changes where it stands. */
const itemActions: ReadonlySet<string> = new Set([
  "review",
  "merge",
  "comment",
]);

/**
 * Read the Attention page again once an action on an item succeeds, such as
 * a merge or an approval, so the item and its page show where it stands now
 * rather than at the next scheduled read. A read already queued does that.
 */
const refreshAttention = Effect.fn("refreshAttention")(function* (
  run: Domain.Run,
) {
  if (
    run.state !== "succeeded" ||
    run.command === null ||
    !itemActions.has(run.command.kind)
  )
    return;

  const store = yield* Store;
  const job = Catalogue.attention.id;

  const waiting = yield* store.runs({ job, states: ["queued"], limit: 1 });

  if (waiting.length > 0) return;

  yield* queue({ job, trigger: "event", release: null });
});

/**
 * Follow a machine run that ended, which no heal looks at: a job still
 * failing on its worker hours after it started, at least twice, such as on a
 * lock something else holds, needs you, and a run there passing settles it.
 */
export const followMachine = Effect.fn("followMachine")(function* (
  run: Domain.Run,
) {
  if (run.command?.kind !== "machine") return;

  const store = yield* Store;
  const { worker } = run.command;
  const key = machineStuckKey(run.job, worker);

  if (RunStates.passing.includes(run.state)) return yield* store.settle(key);

  if (run.state !== "failed") return;

  const now = yield* Clock.currentTimeMillis;
  const { count, since } = yield* store.machineStreak(run.job, worker);

  if (
    count < 2 ||
    since === null ||
    now - since < Duration.toMillis(machineStuckAfter)
  )
    return;

  const name = Option.match(findJob(run.job), {
    onNone: () => run.job,
    onSome: (job) => job.name,
  });

  const hours = Math.round((now - since) / Duration.toMillis("1 hour"));

  yield* store.needs({
    key,
    title: `${name} keeps failing on ${worker}`,
    detail: `Failed ${count} times in a row over ${hours} hours. Latest: ${run.error ?? "no error given"}`,
    job: run.job,
    run: run.id,
  });
});

/**
 * Queue the heals of a failed, lost or handed-off run: one for Upkeep itself,
 * or for the consumers of a bump that failed, one heal over all of them, so a
 * single agent session makes the same fix everywhere. A handed-off run gets a
 * heal for each repository instead. A failed heal never
 * queues another. A failure of a target a heal is already under way for joins
 * that heal. A target past its heals for the day gets no more for now: a
 * consumer's heal waits until its heals free up, and a job failing in itself
 * is parked. A handed-off run broke nothing, so it raises no triage issue.
 * The failed run's state follows: `healing`, `heal-waiting` or `parked`.
 */
const heal = Effect.fn("heal")(function* (
  run: Domain.Run,
  consumers: ReadonlyArray<string>,
) {
  // A command or machine job that failed shows on its run, with nothing for
  // an agent to fix in a repository, and a change you asked for is yours to
  // follow up, as is a draft you asked for
  if (
    run.job === Catalogue.heal.id ||
    run.job === Catalogue.command.id ||
    run.job === Catalogue.change.id ||
    run.job === Catalogue.assist.id ||
    run.command?.kind === "machine" ||
    (run.state !== "failed" && run.state !== "handed-off")
  ) {
    // One that said it needs you, such as a worker missing a tool, does
    if (run.heal === null && run.state === "failed" && run.attention)
      yield* (yield* Store).moveFailed(run.id, "needs-you");

    return;
  }

  const store = yield* Store;
  const limit = yield* healsPerDay;
  const now = yield* Clock.currentTimeMillis;

  const since = now - Duration.toMillis("1 day");

  const targets: ReadonlyArray<Domain.Target> =
    consumers.length === 0
      ? [{ kind: "upkeep" }]
      : consumers.map((repo) => ({ kind: "consumer", repo }));

  const triage = yield* Triage;

  const issues =
    run.state === "handed-off"
      ? []
      : yield* Effect.forEach(targets, (target) => triage.report(run, target));

  // A failure while a heal of the same job and target is under way joins
  // it, so one fault doesn't start a heal for every run that hit it
  const active =
    run.state === "failed" ? yield* store.activeHeals(run.job) : [];

  const healing: Array<{
    readonly repo: string;
    readonly issue: string | null;
    /** An earlier failure whose heal was waiting, which this one takes over. */
    readonly held: string | null;
  }> = [];

  for (const [index, target] of targets.entries()) {
    const issue = Option.getOrNull(issues[index] ?? Option.none());

    const joined = active.find(
      (going) => going.heal !== null && covers(going.heal.target, target),
    );

    if (joined !== undefined) {
      yield* store.joinHeal(run.id, joined.id);
      yield* Effect.logInfo(
        `Joined ${run.job} for ${Domain.targetName(target)} to the heal under way`,
      ).pipe(Effect.annotateLogs({ run: run.id, heal: joined.id }));

      continue;
    }

    const used = yield* store.healsSince(run.job, target, since);

    if (used >= limit) {
      // One consumer failing all day mustn't stop the job for the others, so
      // only a job failing in itself is parked.
      if (target.kind === "consumer") {
        yield* store.wait(run.job, target.repo, run.id, issue);
        yield* Effect.logWarning(
          `Held a heal of ${run.job} for ${target.repo} until its heals free up: past ${limit} heals in 24 hours`,
        ).pipe(Effect.annotateLogs({ run: run.id }));

        continue;
      }

      const reason = `${run.job} failed again after ${used} heals in 24 hours, past the limit of ${limit}`;

      yield* store.park(run.job, reason, issue);
      yield* store.moveFailed(run.id, "parked");
      yield* Effect.logWarning(`Parked ${run.job}`).pipe(
        Effect.annotateLogs({ run: run.id, reason }),
      );

      continue;
    }

    if (target.kind === "upkeep") {
      yield* queue({
        job: Catalogue.heal.id,
        trigger: "heal",
        release: run.release,
        heal: { of: run.id, job: run.job, target, issue },
      });

      continue;
    }

    for (const repo of Domain.targetRepos(target)) {
      const held = (yield* store.waiting()).find(
        (waiting) =>
          waiting.job === run.job &&
          waiting.repo.toLowerCase() === repo.toLowerCase() &&
          waiting.run !== run.id,
      );

      yield* store.stopWaiting(run.job, repo);
      healing.push({ repo, issue, held: held?.run ?? null });
    }
  }

  // A handed-off run's work isn't one fix made everywhere but a review of each
  // repository, so each gets its own heal and the worker's heal lanes can take
  // them side by side
  if (run.state === "handed-off") {
    for (const { repo, issue } of healing) {
      yield* queue({
        job: Catalogue.heal.id,
        trigger: "heal",
        release: run.release,
        heal: {
          of: run.id,
          job: run.job,
          target: { kind: "consumer", repo },
          issue,
        },
      });
    }

    return;
  }

  const [first, ...more] = healing;

  if (first === undefined) return;

  const queued = yield* queue({
    job: Catalogue.heal.id,
    trigger: "heal",
    release: run.release,
    heal: {
      of: run.id,
      job: run.job,
      target:
        more.length === 0
          ? { kind: "consumer", repo: first.repo }
          : {
              kind: "consumers",
              repos: healing.map(({ repo }) => repo),
            },
      issue: healing.find(({ issue }) => issue !== null)?.issue ?? null,
    },
  });

  if (Option.isNone(queued)) return;

  for (const held of new Set(healing.flatMap(({ held }) => held ?? [])))
    yield* store.joinHeal(held, queued.value.id);
});

/** Whether a run is one of a batch, of a job that fans out. */
const batchOf = (run: Domain.Run) =>
  run.batch === null ||
  run.batch === undefined ||
  Option.getOrNull(findJob(run.job))?.fanOut !== true
    ? null
    : run.batch;

/** Whether a run is still to end. */
const open = (run: Domain.Run) =>
  run.state === "queued" || run.state === "running";

/** A batch's first failure, with the errors of every one of them. */
const withErrors = (
  run: Domain.Run,
  runs: ReadonlyArray<Domain.Run>,
): Domain.Run =>
  Struct.assign(run, {
    error: runs.map((each) => each.error ?? "").join("\n\n"),
  });

/**
 * Every run of the batch whose failures a heal is for, the one it heals
 * first, each that failed and joined it.
 */
const healedBatch = Effect.fnUntraced(function* (
  heal: string,
  run: Domain.Run,
) {
  const batch = batchOf(run);

  if (batch === null) return [run];

  const joined = (yield* (yield* Store).batchRuns(batch)).filter(
    (each) => each.id !== run.id && (each.heals ?? []).includes(heal),
  );

  return [run, ...joined];
});

/**
 * Once every run of a batch has ended, queue one heal over the repositories
 * whose runs failed, as one run of the whole job would have, so a single
 * agent session makes the same fix everywhere. It's for the first of them,
 * with every failure's error, and the others join it. Until then a failure
 * waits for the rest of its batch.
 */
const healBatch = Effect.fn("healBatch")(function* (
  ended: Domain.Run,
  batch: string,
) {
  const store = yield* Store;
  const runs = yield* store.batchRuns(batch);

  if (runs.some(open)) {
    if (ended.state === "failed")
      yield* Effect.logInfo(
        `Holding the heal of ${ended.job} for ${ended.repo ?? "every repository"} until its batch finishes`,
      ).pipe(Effect.annotateLogs({ run: ended.id, batch }));

    return;
  }

  const failed = runs.filter(
    (each) => each.state === "failed" && (each.heals ?? []).length === 0,
  );

  const [first, ...rest] = failed;

  if (first === undefined) return;

  const repos = failed.flatMap((each) =>
    each.repo === null || each.repo === undefined ? [] : [each.repo],
  );

  yield* heal(withErrors(first, failed), repos);

  const heals = (yield* store.run(first.id)).heals ?? [];

  for (const id of heals)
    for (const other of rest) yield* store.joinHeal(other.id, id);

  if (heals.length > 0)
    yield* Effect.logInfo(
      `Healing ${first.job} for ${repos.length} repositories of its batch together`,
    ).pipe(Effect.annotateLogs({ run: first.id, batch }));
});

/**
 * Heal a run that ended, or for one of a batch, its batch's failures once
 * the whole batch has ended, however this one ended.
 */
export const healEnded = (
  run: Domain.Run,
  consumers: ReadonlyArray<string>,
) => {
  const batch = batchOf(run);

  return batch === null ? heal(run, consumers) : healBatch(run, batch);
};

/**
 * Queue the releases a job skipped while it was parked or paused, now it's
 * let go. One it's still held for is held again.
 */
const queueHeld = Effect.fn("queueHeld")(function* (job: string) {
  const store = yield* Store;
  const found = findJob(job);

  if (Option.isNone(found)) return;

  for (const release of yield* store.takeHeld(job)) {
    yield* queue({ job: found.value.id, trigger: "release", release });
  }
});

/**
 * Unpark each job whose triage issue has been resolved, once a minute, so
 * resolving the failure in triage lets the job run again.
 */
export const unparkResolved = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Store;
    const triage = yield* Triage;

    yield* Effect.gen(function* () {
      const parked = yield* store.parked();

      for (const [job, { issue }] of parked) {
        if (issue === null || !(yield* triage.resolved(issue))) continue;

        if (yield* store.unpark(job)) {
          yield* Effect.logInfo(`Unparked ${job}: its triage issue resolved`);
          yield* queueHeld(job).pipe(Effect.provideService(Store, store));
        }
      }
    }).pipe(
      Effect.catchCause(Effect.logError),
      Effect.repeat(Schedule.spaced(Duration.minutes(1))),
      Effect.forkScoped,
    );
  }),
);

/** How long a parked job waits before each retry: these, then `parkedRetryLast` each time. */
const parkedRetryWaits = ["1 hour", "2 hours", "4 hours"] as const;
const parkedRetryLast = "12 hours";

/**
 * Unpark a parked job once a run of it passes, such as one of `retryParked`'s,
 * and queue the releases it held.
 */
const unparkPassed = Effect.fn("unparkPassed")(function* (run: Domain.Run) {
  if (!RunStates.passing.includes(run.state)) return;

  const store = yield* Store;

  if (!(yield* store.parked()).has(run.job)) return;

  if (yield* store.unpark(run.job)) {
    yield* Effect.logInfo(`Unparked ${run.job}: a run of it passed`).pipe(
      Effect.annotateLogs({ run: run.id }),
    );
    yield* queueHeld(run.job);
  }
});

/**
 * Run each parked job again by itself, spaced out: 1, 2 and 4 hours after
 * its last try, then every 12 hours, counting the tries since it last
 * passed. Each retry is the run that parked it again, as a manual run, so a
 * parked job still runs, and one that passes unparks it. A paused job waits.
 */
export const retryParked = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Store;

    yield* Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const paused = yield* store.paused();

      for (const [job, parked] of yield* store.parked()) {
        if (paused.has(job) || Option.isNone(findJob(job))) continue;

        const recent = yield* store.runs({ job, limit: 50 });

        const passed = recent.findIndex(({ state }) =>
          RunStates.passing.includes(state),
        );

        // Newest first, so its failures since it last passed come first
        const failing = passed === -1 ? recent : recent.slice(0, passed);

        if (failing.some(({ finishedAt }) => finishedAt === null)) continue;

        const tries = failing.filter(({ trigger }) => trigger === "manual");
        const last = Math.max(parked.at, ...tries.map((run) => run.queuedAt));

        const wait = Duration.toMillis(
          parkedRetryWaits[tries.length] ?? parkedRetryLast,
        );

        const from = failing.find(({ trigger }) => trigger !== "heal");

        if (now - last < wait || from === undefined) continue;

        const queued = yield* queue({
          job,
          trigger: "manual",
          release: from.release,
          repo: from.repo ?? null,
          command: from.command,
        });

        if (Option.isSome(queued))
          yield* Effect.logInfo(
            `Ran parked ${job} again, try ${tries.length + 1}`,
          ).pipe(Effect.annotateLogs({ run: queued.value.id }));
      }
    }).pipe(
      Effect.provideService(Store, store),
      Effect.catchCause(Effect.logError),
      Effect.repeat(Schedule.spaced(Duration.minutes(5))),
      Effect.forkScoped,
    );
  }),
);

/**
 * Drop the waiting heals a finished run settles: a later run of the same job,
 * for the same released repository, that reached the consumer without it
 * failing. A run that failed in itself says nothing about its consumers.
 */
const settleWaiting = Effect.fn("settleWaiting")(function* (
  run: Domain.Run,
  consumers: ReadonlyArray<string>,
) {
  if (run.job === Catalogue.heal.id) return;

  if (
    run.state !== "succeeded" &&
    !(
      (run.state === "failed" || run.state === "handed-off") &&
      consumers.length > 0
    )
  )
    return;

  const store = yield* Store;
  const failed = new Set(consumers.map((repo) => repo.toLowerCase()));

  for (const waiting of yield* store.waiting()) {
    if (
      waiting.job !== run.job ||
      waiting.run === run.id ||
      failed.has(waiting.repo.toLowerCase())
    )
      continue;

    const held = yield* store
      .run(waiting.run)
      .pipe(Effect.catchTag("RunNotFound", () => Effect.succeed(null)));

    if (held !== null && held.release?.repo !== run.release?.repo) continue;

    if (yield* store.stopWaiting(waiting.job, waiting.repo)) {
      yield* Effect.logInfo(
        `Dropped a waiting heal of ${waiting.job} for ${waiting.repo}: a later run reached it`,
      ).pipe(Effect.annotateLogs({ run: run.id }));

      // Its failure is over once nothing is waiting to heal it elsewhere
      const still = (yield* store.waiting()).some(
        (other) => other.run === waiting.run,
      );

      if (!still) yield* store.settleRuns([waiting.run], run.id);
    }
  }
});

/**
 * Settle the heals a finished run shows are no longer needed: ones of the
 * same job, for the same released repository, raised before it was queued,
 * whose consumers it reached without failing. A heal of Upkeep itself is
 * settled by a run that succeeded or handed off. Fixes made outside Upkeep then stop
 * asking for a person, and the failed runs those heals were for are healed.
 */
const settleHeals = Effect.fn("settleHeals")(function* (
  run: Domain.Run,
  consumers: ReadonlyArray<string>,
) {
  if (run.job === Catalogue.heal.id) return;

  if (
    run.state !== "succeeded" &&
    !(
      (run.state === "failed" || run.state === "handed-off") &&
      consumers.length > 0
    )
  )
    return;

  const store = yield* Store;
  const failed = new Set(consumers.map((repo) => repo.toLowerCase()));
  const scope = run.repo?.toLowerCase() ?? null;

  const reached = (repo: string) =>
    !failed.has(repo.toLowerCase()) &&
    (scope === null || scope === repo.toLowerCase());

  const settled = (yield* store.healsNeeding(run.job)).filter(
    ({ heal, release, queuedAt }) =>
      heal !== null &&
      queuedAt < run.queuedAt &&
      release?.repo === run.release?.repo &&
      (heal.target.kind === "upkeep"
        ? run.state !== "failed"
        : Domain.targetRepos(heal.target).every(reached)),
  );

  if (settled.length === 0) return;

  yield* store.settleHeals(
    run.job,
    settled.map(({ id }) => id),
  );
  yield* store.settleRuns(
    settled.map(({ id }) => id),
    run.id,
  );
  yield* Effect.logInfo(
    `Settled ${settled.length} heal${settled.length === 1 ? "" : "s"} of ${run.job}: a later run got through`,
  ).pipe(Effect.annotateLogs({ run: run.id }));
});

/**
 * Settle a repository's older drift heals still waiting on you once a later
 * one for it ends with nothing to fix or a fix pushed: a drift review looks at
 * all of a repository's drift as it stands, so what they asked is done or out
 * of date.
 */
const settleDriftHeals = Effect.fn("settleDriftHeals")(function* (
  run: Domain.Run,
) {
  if (
    run.heal === null ||
    run.heal.job !== Catalogue.driftReview.id ||
    run.heal.target.kind !== "consumer" ||
    (run.state !== "nothing-to-fix" && run.state !== "fix-pushed")
  )
    return;

  const store = yield* Store;
  const repo = run.heal.target.repo.toLowerCase();

  const stale = (yield* store.healsNeeding(run.heal.job)).filter(
    ({ id, heal, queuedAt }) =>
      id !== run.id &&
      queuedAt < run.queuedAt &&
      heal?.target.kind === "consumer" &&
      heal.target.repo.toLowerCase() === repo,
  );

  if (stale.length === 0) return;

  yield* store.settleHeals(
    run.heal.job,
    stale.map(({ id }) => id),
    run.id,
  );
  yield* Effect.logInfo(
    `Settled ${stale.length} older drift heal${stale.length === 1 ? "" : "s"} of ${repo}: a later one found it done`,
  ).pipe(Effect.annotateLogs({ run: run.id }));
});

/**
 * Follow a run that ended on the heals around it: drop the waiting heals and
 * settle the heals it shows are no longer needed, then heal it or its batch.
 * Each step that breaks is logged and the rest still run.
 */
export const followEnded = Effect.fn("followEnded")(function* (
  ended: Domain.Run,
  consumers: ReadonlyArray<string>,
) {
  yield* settleWaiting(ended, consumers).pipe(
    Effect.catchCause(Effect.logError),
  );
  yield* settleHeals(ended, consumers).pipe(Effect.catchCause(Effect.logError));
  yield* settleDriftHeals(ended).pipe(Effect.catchCause(Effect.logError));
  yield* healEnded(ended, consumers).pipe(Effect.catchCause(Effect.logError));
});

/**
 * Queue each waiting heal whose consumer's heals in the last 24 hours have
 * dropped under the limit. One whose failed run has been pruned is dropped.
 */
export const healWaitingOnce = Effect.fn("healWaitingOnce")(function* () {
  const store = yield* Store;
  const limit = yield* healsPerDay;
  const now = yield* Clock.currentTimeMillis;
  const since = now - Duration.toMillis("1 day");

  for (const waiting of yield* store.waiting()) {
    const target: Domain.Target = { kind: "consumer", repo: waiting.repo };

    if ((yield* store.healsSince(waiting.job, target, since)) >= limit)
      continue;

    const held = yield* store
      .run(waiting.run)
      .pipe(Effect.catchTag("RunNotFound", () => Effect.succeed(null)));

    if (held === null) {
      yield* store.stopWaiting(waiting.job, waiting.repo);
      yield* Effect.logInfo(
        `Dropped a waiting heal of ${waiting.job} for ${waiting.repo}: its run is gone`,
      );

      continue;
    }

    const queued = yield* queue({
      job: Catalogue.heal.id,
      trigger: "heal",
      release: held.release,
      heal: { of: held.id, job: waiting.job, target, issue: waiting.issue },
    });

    // A paused or parked heal stays waiting until it's let go.
    if (Option.isSome(queued))
      yield* store.stopWaiting(waiting.job, waiting.repo);
  }
});

/** Queue the waiting heals whose heals free up, once a minute. */
export const healWaiting = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Store;

    yield* healWaitingOnce().pipe(
      Effect.provideService(Store, store),
      Effect.catchCause(Effect.logError),
      Effect.repeat(Schedule.spaced(Duration.minutes(1))),
      Effect.forkScoped,
    );
  }),
);

/**
 * Run each run GitHub stopped again, 30 minutes after it ended, checked every
 * 5 minutes: the worker waited up to two hours for GitHub already, so it's
 * likely back, and a run that hits it again waits again. Only the latest of a
 * chain of such runs is run again, and none from more than 2 days ago, which
 * the job's later runs have long covered or you can run again by hand. A
 * parked or paused job's wait until it's let go.
 */
export const retryGitHubDown = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Store;

    yield* Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const parked = yield* store.parked();
      const paused = yield* store.paused();

      const due = (yield* store.runs({
        state: "github-down",
        limit: 100,
      })).filter(
        ({ job, retry, finishedAt }) =>
          !parked.has(job) &&
          !paused.has(job) &&
          retry == null &&
          finishedAt !== null &&
          finishedAt <= now - Duration.toMillis("30 minutes") &&
          finishedAt >= now - Duration.toMillis("2 days"),
      );

      for (const down of due) {
        const queued = yield* queue({
          job: down.job,
          trigger: down.trigger,
          release: down.release,
          repo: down.repo ?? null,
          command: down.command,
        });

        if (Option.isNone(queued)) continue;

        yield* store.retried(down.id, queued.value.id);
        yield* Effect.logInfo(`Ran ${down.job} again: GitHub stopped it`).pipe(
          Effect.annotateLogs({ run: down.id, retry: queued.value.id }),
        );
      }
    }).pipe(
      Effect.provideService(Store, store),
      Effect.catchCause(Effect.logError),
      Effect.repeat(Schedule.spaced(Duration.minutes(5))),
      Effect.forkScoped,
    );
  }),
);

/** A heal run's record and the run it's healing. Other runs aren't found. */
const healedRun = Effect.fnUntraced(function* (id: string) {
  const store = yield* Store;
  const healing = yield* store.run(id);

  if (healing.heal === null) return yield* new Api.RunNotFound({ id });

  return { heal: healing.heal, run: yield* store.run(healing.heal.of) };
});

const JobsHandlers = HttpApiBuilder.group(
  Api.Api,
  "jobs",
  Effect.fn(function* (handlers) {
    const store = yield* Store;
    const addresses = yield* Addresses;

    return handlers.handleAll({
      list: Effect.fn(function* () {
        const latest = yield* store.latestRuns().pipe(Effect.orDie);
        const parked = yield* store.parked().pipe(Effect.orDie);
        const paused = yield* store.paused().pipe(Effect.orDie);
        const waiting = yield* store.waiting().pipe(Effect.orDie);

        const machines = yield* store
          .machineRuns(Catalogue.machineJobs.map((job) => job.id))
          .pipe(Effect.orDie);

        const batches = yield* store.latestBatches().pipe(Effect.orDie);

        return Catalogue.jobs.map((job): Domain.JobStatus => ({
          id: job.id,
          name: job.name,
          description: job.description,
          schedule: job.schedule,
          onRelease: job.onRelease,
          lane: job.lane,
          tracked: job.tracked,
          lastRun: latest.get(job.id) ?? null,
          parked: parked.get(job.id) ?? null,
          paused: paused.get(job.id) ?? null,
          waiting: waiting
            .filter((entry) => entry.job === job.id)
            .map(({ run, repo, at }) => ({ run, repo, at })),
          ...(job.machine === true && {
            machine: true,
            machines: machines.get(job.id) ?? [],
          }),
          ...(job.fanOut === true && {
            fanOut: true,
            batch: batches.get(job.id) ?? null,
          }),
        }));
      }),
      agents: () => store.agents().pipe(Effect.orDie),
      here: Effect.fn(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        const worker = Option.isSome(request.remoteAddress)
          ? yield* addresses.workerAt(request.remoteAddress.value)
          : Option.none();

        return { worker: Option.getOrNull(worker) };
      }),
      run: Effect.fn(function* ({ params, payload }) {
        const job = findJob(params.id);

        if (Option.isNone(job)) {
          return yield* new Api.JobNotFound({ id: params.id });
        }

        if (job.value.onRelease && payload.release === undefined) {
          return yield* new Api.ReleaseRequired({ id: params.id });
        }

        const repo =
          payload.repo === undefined
            ? null
            : yield* scopeTo(store, job.value, payload.repo);

        const queued = yield* (
          job.value.machine === true
            ? queueMachine(job.value, "manual")
            : queue({
                job: params.id,
                trigger: "manual",
                release: payload.release ?? null,
                repo,
              })
        ).pipe(Effect.provideService(Store, store), Effect.orDie);

        return yield* Option.match(queued, {
          onNone: () =>
            job.value.machine === true
              ? Effect.die(new Error("No live worker runs it"))
              : Effect.die(new Error("A manual run wasn't queued")),
          onSome: Effect.succeed,
        });
      }),
      unpark: Effect.fn(function* ({ params }) {
        if (Option.isNone(findJob(params.id))) {
          return yield* new Api.JobNotFound({ id: params.id });
        }

        const admin = yield* Api.CurrentAdmin;

        if (yield* store.unpark(params.id).pipe(Effect.orDie)) {
          yield* Effect.logInfo(`Unparked ${params.id}`).pipe(
            Effect.annotateLogs({ admin: admin.name }),
          );
          yield* queueHeld(params.id).pipe(
            Effect.provideService(Store, store),
            Effect.orDie,
          );
        }
      }),
      pause: Effect.fn(function* ({ params, payload }) {
        if (Option.isNone(findJob(params.id))) {
          return yield* new Api.JobNotFound({ id: params.id });
        }

        const admin = yield* Api.CurrentAdmin;

        yield* store
          .pause(params.id, admin.name, payload.reason)
          .pipe(Effect.orDie);
        yield* Effect.logInfo(`Paused ${params.id}`).pipe(
          Effect.annotateLogs({ admin: admin.name, reason: payload.reason }),
        );
      }),
      resume: Effect.fn(function* ({ params }) {
        if (Option.isNone(findJob(params.id))) {
          return yield* new Api.JobNotFound({ id: params.id });
        }

        const admin = yield* Api.CurrentAdmin;

        if (yield* store.resume(params.id).pipe(Effect.orDie)) {
          yield* Effect.logInfo(`Resumed ${params.id}`).pipe(
            Effect.annotateLogs({ admin: admin.name }),
          );
          yield* queueHeld(params.id).pipe(
            Effect.provideService(Store, store),
            Effect.orDie,
          );
        }
      }),
    });
  }),
);

const RunsHandlers = HttpApiBuilder.group(
  Api.Api,
  "runs",
  Effect.fn(function* (handlers) {
    const store = yield* Store;
    const triage = yield* Triage;

    return handlers.handleAll({
      list: ({ query }) =>
        store
          .runs({
            job: query.job,
            state: query.state,
            states: runStates(query.states),
            open: query.open === "true",
            limit: bounded(query.limit, defaultRuns, Api.maxRuns),
            before: query.before,
            since: query.since,
            until: query.until,
          })
          .pipe(Effect.orDie),
      get: ({ params }) =>
        store.run(params.id).pipe(Effect.catchTag("StoreError", Effect.die)),
      log: ({ params, query }) =>
        store
          .log(params.id, query.after ?? 0, defaultLogLines)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      cancel: Effect.fn(function* ({ params }) {
        const admin = yield* Api.CurrentAdmin;

        const cancelled = yield* store
          .cancel(params.id, admin.name)
          .pipe(Effect.catchTag("StoreError", Effect.die));

        yield* Effect.logInfo(
          `${cancelled.dropped ? "Dropped" : "Cancelled"} ${cancelled.run.job}`,
        ).pipe(Effect.annotateLogs({ run: params.id, admin: admin.name }));

        // The last of a batch to end heals the failures the batch held
        const batch = batchOf(cancelled.run);

        if (batch !== null)
          yield* healBatch(cancelled.run, batch).pipe(
            Effect.provideService(Store, store),
            Effect.provideService(Triage, triage),
            Effect.catchCause(Effect.logError),
          );

        return cancelled;
      }),
      retry: Effect.fn(function* ({ params }) {
        const admin = yield* Api.CurrentAdmin;

        return yield* Effect.gen(function* () {
          const found = yield* store.run(params.id);

          if (found.state === "queued" || found.state === "running")
            return yield* new Api.RunGoing({
              id: params.id,
              state: found.state,
            });

          // A job that's been removed or renamed has no worker to run it
          if (Option.isNone(findJob(found.job)))
            return yield* new Api.JobNotFound({ id: found.job });

          if (found.release === null && Catalogue.needsRelease(found.job))
            return yield* new Api.ReleaseRequired({ id: found.job });

          const again = {
            job: found.job,
            trigger: "manual" as const,
            release: found.release,
            repo: found.repo ?? null,
            command: found.command,
          };

          const queued = yield* found.heal === null
            ? queue(again)
            : queue({
                ...again,
                heal: {
                  of: found.heal.of,
                  job: found.heal.job,
                  target: found.heal.target,
                  issue: found.heal.issue,
                },
              });

          yield* store.dismissRun(params.id);

          if (found.heal === null && Option.isSome(queued))
            yield* store.retried(params.id, queued.value.id);

          yield* Effect.logInfo(`Ran ${found.job} again`).pipe(
            Effect.annotateLogs({ run: params.id, admin: admin.name }),
          );

          return yield* Option.match(queued, {
            onNone: () => Effect.die(new Error("A manual run wasn't queued")),
            onSome: Effect.succeed,
          });
        }).pipe(
          Effect.provideService(Store, store),
          Effect.catchTag("StoreError", Effect.die),
        );
      }),
      dismiss: Effect.fn(function* ({ params }) {
        const admin = yield* Api.CurrentAdmin;

        const dismissed = yield* store
          .dismissRun(params.id)
          .pipe(Effect.catchTag("StoreError", Effect.die));

        yield* Effect.logInfo(`Dismissed ${dismissed.job}`).pipe(
          Effect.annotateLogs({ run: params.id, admin: admin.name }),
        );

        return dismissed;
      }),
      schedules: ({ params }) =>
        store
          .runSchedules(params.id)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
    });
  }),
);

const ActivityHandlers = HttpApiBuilder.group(
  Api.Api,
  "activity",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    return handlers.handleAll({
      get: Effect.fn(function* ({ query }) {
        const now = yield* Clock.currentTimeMillis;
        const hours = Math.min(Math.max(query.hours ?? 24, 1), 24 * 30);

        return yield* store
          .activity(now - hours * 3_600_000)
          .pipe(Effect.orDie);
      }),
    });
  }),
);

/** Join counted things into a line: `2 need you, 1 skill change waiting`. */
const counted = (parts: ReadonlyArray<string | null>) =>
  parts.filter((part) => part !== null).join(", ");

/**
 * Upkeep's one status: what needs you (each item that needs a person, such
 * as a heal that asked or a parked job, skill changes waiting for
 * approval and releases suggested), the parked jobs and the live workers.
 */
export const status = Effect.fn("status")(function* () {
  const store = yield* Store;
  const now = yield* Clock.currentTimeMillis;
  const live = yield* liveWorkers();
  const workers = live.map((worker) => worker.worker);
  const parked = [...(yield* store.parked()).keys()].toSorted();
  const needing = yield* store.needsYou();

  // A worker that only keeps its own machine current, or takes only some
  // jobs, leaves the rest to others, so with none of those live the scheduled
  // jobs they'd run wait, such as while the one worker taking them is down
  const scheduled = Catalogue.jobs.filter(
    (job) => job.stage === undefined && job.schedule !== null,
  );

  const unrun = scheduled
    .filter(
      (job) => !live.some((worker) => Catalogue.runsOn(job, worker.machine)),
    )
    .map((job) => job.id);

  const idle =
    workers.length === 0
      ? "no worker is live"
      : unrun.length === scheduled.length
        ? "no live worker runs jobs"
        : unrun.length > 0
          ? `no live worker runs ${unrun.length === 1 ? (unrun[0] ?? "") : `${unrun.slice(0, -1).join(", ")} or ${unrun.at(-1) ?? ""}`}`
          : null;

  const entries: ReadonlyArray<Domain.NeedsYou> = needing.map((entry) => ({
    kind: "needs",
    title: entry.title,
    path:
      entry.run !== null
        ? `runs/${encodeURIComponent(entry.run)}`
        : entry.job !== null
          ? `jobs/${encodeURIComponent(entry.job)}`
          : "",
    at: entry.lastAt,
    ...(entry.session?.prompt !== undefined && {
      prompt: { worker: entry.session.worker, ...entry.session.prompt },
    }),
  }));

  // A note an agent flagged as out of date waits for you to keep or drop it
  const staleNotes: ReadonlyArray<Domain.NeedsYou> = (yield* store.notes(true))
    .filter((note) => note.stale !== null)
    .map((note) => ({
      kind: "needs",
      title: `Note for ${Domain.noteScopeName(note.scope)} may be out of date: ${note.stale?.reason ?? ""}`,
      path: Domain.noteScopePath(note.scope),
      at: note.stale?.at ?? note.updatedAt,
    }));

  const changes: ReadonlyArray<Domain.NeedsYou> = (yield* store.skillChanges())
    .filter((change) => change.state === "waiting")
    .map((change) => ({
      kind: "skill-change",
      title: `Skill change waiting: ${change.title}`,
      path: "skills",
      at: change.at,
    }));

  const proposals: ReadonlyArray<Domain.NeedsYou> = (yield* store.proposals())
    .filter((proposal) => proposal.state === "waiting")
    .map((proposal) => ({
      kind: "proposal",
      title: `Proposal for ${proposal.repo.split("/").at(-1) ?? proposal.repo}: ${proposal.title}`,
      path: "proposals",
      at: proposal.at,
    }));

  // A complete, current comparison whose suggestion reaches the repository's
  // minimum, once per suggestion, as the worker tells each title once
  const releases: ReadonlyArray<Domain.NeedsYou> =
    (yield* store.releasesPage()).repos.flatMap((entry) =>
      entry.snapshot === null ||
      entry.stale ||
      !entry.snapshot.complete ||
      !entry.needsRelease ||
      !entry.notify.enabled ||
      !Releases.atLeast(entry.snapshot.suggestion, entry.notify.minimumImpact)
        ? []
        : [
            {
              kind: "release" as const,
              title: `${entry.name}: ${entry.snapshot.suggestion} release suggested`,
              path: `releases/${entry.repo}`,
              at: entry.snapshot.checkedAt,
            },
          ],
    );

  const needs = [
    ...entries,
    ...staleNotes,
    ...changes,
    ...proposals,
    ...releases,
  ].toSorted((a, b) => b.at - a.at);

  // A suggested release is there to be told about, not something wrong
  const health: Domain.Health =
    idle !== null
      ? "degraded"
      : entries.length + changes.length + proposals.length + staleNotes.length >
          0
        ? "warning"
        : "ok";

  const summary =
    needs.length === 0
      ? idle === null
        ? "Nothing needs you"
        : `Nothing needs you, but ${idle}`
      : counted([
          entries.length === 0
            ? null
            : `${entries.length} ${entries.length === 1 ? "thing needs" : "things need"} you`,
          staleNotes.length === 0
            ? null
            : `${staleNotes.length} ${staleNotes.length === 1 ? "note" : "notes"} to check`,
          changes.length === 0
            ? null
            : `${changes.length} skill ${changes.length === 1 ? "change" : "changes"} waiting`,
          proposals.length === 0
            ? null
            : `${proposals.length} ${proposals.length === 1 ? "proposal" : "proposals"} waiting`,
          releases.length === 0
            ? null
            : `${releases.length} ${releases.length === 1 ? "release" : "releases"} suggested`,
          workers.length === 0 ? "no worker live" : idle,
        ]);

  return { health, summary, needs, parked, workers, at: now };
});

const TimelineHandlers = HttpApiBuilder.group(
  Api.Api,
  "timeline",
  Effect.fn(function* (handlers) {
    const store = yield* Store;
    const isKind = Schema.is(Domain.TimelineKind);

    return handlers.handleAll({
      get: ({ query }) =>
        store
          .timeline({
            before: query.before,
            kinds: query.kinds?.split(",").filter(isKind),
            repos: query.repos?.split(",").filter((repo) => repo !== ""),
            who: query.who,
            limit: bounded(
              query.limit,
              defaultTimelineGroups,
              Api.maxTimelineGroups,
            ),
          })
          .pipe(Effect.orDie),
    });
  }),
);

const StatusHandlers = HttpApiBuilder.group(
  Api.Api,
  "status",
  Effect.fn(function* (handlers) {
    const store = yield* Store;
    const opencodes = yield* OpenCodes;

    return handlers.handleAll({
      get: () =>
        status().pipe(Effect.provideService(Store, store), Effect.orDie),
      changes: () => Effect.succeed(store.changes),
      answerPrompt: ({ payload }) =>
        answerPrompt(payload).pipe(
          Effect.provideService(Store, store),
          Effect.provideService(OpenCodes, opencodes),
        ),
    });
  }),
);

const failedAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ failed: Schema.String })),
);

/**
 * Carry out your answer to a permission prompt on the machine it waits on,
 * through that machine's worker, then settle its entry so it stops needing
 * you at once. The worker's next pass withdraws its Inbox question.
 */
const answerPrompt = Effect.fn("answerPrompt")(function* (
  answer: Api.PromptAnswer,
) {
  const store = yield* Store;

  const { body } = yield* Machines.call(
    answer.worker,
    "answerPrompt",
    JSON.stringify({
      session: answer.session,
      id: answer.id,
      decision: answer.decision,
      ...(answer.message !== undefined && { message: answer.message }),
    }),
  );

  const failed = failedAnswer(body);

  if (Option.isSome(failed))
    return yield* new Api.MachineUnavailable({
      message: failed.value.failed,
      offline: false,
    });

  yield* store.settle(promptKey(answer.worker, answer.id)).pipe(Effect.orDie);
  yield* Effect.logInfo(
    `Permission prompt ${answer.id} on ${answer.worker}: ${answer.decision}`,
  );
});

/**
 * The binary this server runs, for a worker on the same system and
 * architecture to update itself to the server's version. A server run from
 * source has none to hand out.
 */
const ownBinary = Effect.fn("ownBinary")(function* (
  platform: string,
  arch: string,
) {
  const fs = yield* FileSystem.FileSystem;

  if (version === "dev")
    return yield* new Api.BinaryUnavailable({
      message: "The server runs from source, so it has no binary to hand out",
    });

  if (platform !== process.platform || arch !== process.arch)
    return yield* new Api.BinaryUnavailable({
      message: `The server's binary is for ${process.platform} ${process.arch}, not ${platform} ${arch}`,
    });

  return HttpApiSchema.withHeaders({
    // Headers are already sent by the time anything fails, so a failure
    // ends the download early, which the worker's check of it catches
    body: fs.stream(process.execPath).pipe(
      Stream.mapError(
        (error) => new Api.BinaryUnavailable({ message: error.message }),
      ),
      Stream.tapError((error) =>
        Effect.logWarning(
          `A worker's download of the binary stopped: ${error.message}`,
        ),
      ),
    ),
    headers: { "x-upkeep-version": version },
  });
});

const WorkHandlers = HttpApiBuilder.group(
  Api.Api,
  "work",
  Effect.fn(function* (handlers) {
    const store = yield* Store;
    const triage = yield* Triage;
    const app = yield* GitHubApp;
    const bot = yield* Bot;
    const inbox = yield* Inbox;
    const fs = yield* FileSystem.FileSystem;
    const opencodes = yield* OpenCodes;

    return handlers.handleAll({
      binary: Effect.fn(function* ({ query }) {
        const worker = yield* Api.CurrentWorker;

        const binary = yield* ownBinary(query.platform, query.arch).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );

        yield* Effect.logInfo(
          `Handed ${worker.name} the server's binary, ${version}`,
        );

        return binary;
      }),
      claim: Effect.fn(function* ({ payload }) {
        const worker = yield* Api.CurrentWorker;
        const speaks = payload.protocol ?? 0;

        // An older worker couldn't decode what it would be given, so it gets
        // nothing rather than a run it strands
        if (speaks < Api.protocol) {
          yield* Effect.logWarning(
            `Refused work to ${worker.name}: it's older than the server`,
          ).pipe(
            Effect.annotateLogs({ protocol: speaks, server: Api.protocol }),
          );

          return yield* new Api.WorkerOutdated({
            worker: speaks,
            server: Api.protocol,
          });
        }

        if (payload.agents !== undefined) {
          yield* store
            .setAgents(worker.name, payload.agents, payload.machine)
            .pipe(Effect.orDie);
        }

        const take = Effect.uninterruptible(
          store.claim(payload.jobs, worker.name).pipe(Effect.orDie),
        );

        // Hearing of changes starts before the first look, so a run queued
        // between that look and the wait still wakes it
        const run = yield* Effect.scoped(
          Effect.gen(function* () {
            const changes = yield* store.subscribe;
            const first = yield* take;

            if (Option.isSome(first) || payload.wait === undefined)
              return first;

            return yield* held(
              changes,
              payload.wait,
              ({ topic }) => topic === "runs",
              take,
            );
          }),
        );

        if (Option.isSome(run)) {
          yield* Effect.logInfo(`${worker.name} took ${run.value.job}`).pipe(
            Effect.annotateLogs({ run: run.value.id }),
          );
        }

        return { run: Option.getOrNull(run) };
      }),
      status: () =>
        status().pipe(Effect.provideService(Store, store), Effect.orDie),
      githubToken: () =>
        app.token().pipe(
          Effect.map(Option.getOrNull),
          // Without a token the worker uses its machine's login, so a failure
          // is only logged
          Effect.catchTag("GitHubAppError", (error) =>
            Effect.logWarning(error.message).pipe(Effect.as(null)),
          ),
        ),
      heartbeat: Effect.fn(function* ({ params, query }) {
        const worker = yield* Api.CurrentWorker;

        // Held until the run stops being this worker's, failing then as
        // `RunNotClaimed`, or until the wait is up
        yield* Effect.scoped(
          Effect.gen(function* () {
            const changes = yield* store.subscribe;

            yield* store.heartbeat(params.id, worker.name);

            if (query.wait === undefined) return;

            yield* held(
              changes,
              query.wait,
              (change) => change.topic === "runs" && change.run === params.id,
              store
                .claimed(params.id, worker.name)
                .pipe(Effect.as(Option.none())),
            );
          }),
        ).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      log: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store
          .appendLog(params.id, worker.name, payload.lines)
          .pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      finish: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        if (payload.interrupted === true) {
          const requeued = yield* store
            .requeue(params.id, worker.name)
            .pipe(Effect.catchTag("StoreError", Effect.die));

          if (Option.isSome(requeued)) {
            yield* Effect.logInfo(
              `Requeued ${requeued.value.job}: ${worker.name} stopped mid-run`,
            ).pipe(Effect.annotateLogs({ run: params.id }));

            return;
          }
        }

        const ended = yield* store
          .finish(
            params.id,
            worker.name,
            payload.outcome,
            payload.error ?? null,
          )
          .pipe(Effect.catchTag("StoreError", Effect.die));

        yield* Effect.logInfo(`Run ${payload.outcome}`).pipe(
          Effect.annotateLogs({ run: params.id, worker: worker.name }),
        );

        yield* followEnded(ended, payload.consumers ?? []).pipe(
          Effect.provideService(Store, store),
          Effect.provideService(Triage, triage),
        );

        yield* followMachine(ended).pipe(
          Effect.provideService(Store, store),
          Effect.catchCause(Effect.logError),
        );

        yield* unparkPassed(ended).pipe(
          Effect.provideService(Store, store),
          Effect.catchCause(Effect.logError),
        );

        yield* refreshAttention(ended).pipe(
          Effect.provideService(Store, store),
          Effect.catchCause(Effect.logError),
        );
      }),
      report: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store
          .report(params.id, worker.name, payload)
          .pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      heal: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store
          .updateHeal(params.id, worker.name, payload)
          .pipe(Effect.catchTag("StoreError", Effect.die));

        // A pushed fix settles the failure in triage, with a note on how.
        if (payload.commit === undefined) return;

        const updated = yield* store
          .run(params.id)
          .pipe(Effect.catchTag("StoreError", Effect.die));

        const record = updated.heal;

        if (record === null || record.issue === null) return;

        yield* triage.resolve(
          record.issue,
          [
            `Fixed by Upkeep's heal run ${updated.id} in ${payload.commit}.`,
            "",
            `What broke: ${record.reason ?? record.job}`,
            ...record.actions.map((action) => `- ${action}`),
          ].join("\n"),
        );
      }),
      shareSession: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store
          .shareSession(params.id, worker.name, payload)
          .pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      session: ({ params }) =>
        store
          .session(params.id)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      healing: Effect.fn(function* ({ params }) {
        const worker = yield* Api.CurrentWorker;

        return yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);

          const { heal, run } = yield* healedRun(params.id);

          // A batch's heal reads every failure it's for, sharing the log's room
          const runs = yield* healedBatch(params.id, run);

          const lines = Math.max(
            40,
            Math.floor(Api.healLogLines / runs.length),
          );

          const logs = yield* Effect.forEach(runs, (each) =>
            store.logTail(each.id, lines),
          );

          return {
            heal,
            run: runs.length === 1 ? run : withErrors(run, runs),
            log: logs.flat(),
            precedents:
              heal.issue === null ? [] : yield* triage.precedents(heal.issue),
            earlier: yield* store.earlierHeals(
              params.id,
              heal.job,
              heal.target,
              Api.earlierHeals,
            ),
          };
        }).pipe(
          Effect.provideService(Store, store),
          Effect.catchTag("StoreError", Effect.die),
        );
      }),
      heals: ({ query }) => store.heals(query.since).pipe(Effect.orDie),
      leftForYou: ({ query }) =>
        store.leftForYou(query.since).pipe(Effect.orDie),
      tasks: () => store.tasks(false).pipe(Effect.orDie),
      inboxWaiting: () =>
        inbox.waiting.pipe(Effect.map(({ threads }) => threads)),
      notes: () => store.notes(true).pipe(Effect.orDie),
      addNote: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        return yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);

          return yield* store.addNote({ ...payload, run: params.id });
        }).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      staleNote: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        return yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);

          return yield* store.staleNote(params.note, {
            reason: payload.reason,
            run: params.id,
          });
        }).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      claimWiki: Effect.fn(function* ({ params }) {
        const worker = yield* Api.CurrentWorker;

        return yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);

          return yield* store.claimWikiEntries(params.id);
        }).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      settleWiki: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);

          // A run files a batch at a time, so the rest get a run of their own
          if (yield* store.settleWikiEntries(params.id, payload))
            yield* store.queueRun({
              job: Catalogue.wiki.id,
              trigger: "manual",
              release: null,
              command: null,
            });
        }).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      putWikiPages: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);
          yield* store.putWikiPages(payload);
        }).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      reportContext: Effect.fn(function* ({ params }) {
        const worker = yield* Api.CurrentWorker;

        return yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);

          return yield* store.reports.context(params.report);
        }).pipe(
          Effect.catchTag("StoreError", Effect.die),
          Effect.catchTag("ReportsError", Effect.die),
        );
      }),
      putReportEntry: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        return yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);

          return yield* store.reports.putEntry(params.report, payload);
        }).pipe(
          Effect.catchTag("StoreError", Effect.die),
          Effect.catchTag("ReportsError", Effect.die),
        );
      }),
      addWikiEntries: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);

          // What the run's agent sent at once is one group, filed together
          yield* store.addWikiEntries(payload, params.id);

          if (payload.length > 0)
            yield* store.queueRun({
              job: Catalogue.wiki.id,
              trigger: "manual",
              release: null,
              command: null,
            });
        }).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      sourceStates: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        return yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);

          return yield* store.sourceStates(payload.repos);
        }).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      recordSourceChecks: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);
          yield* store.recordSourceChecks(payload.repo, payload.checks);
        }).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      pendFullReviews: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);
          yield* store.pendFullReviews(payload.repos);
        }).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      queueSourceReviews: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        return yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);

          return yield* store.queueSourceReviews(payload.repos, payload.daily);
        }).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      putProposals: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        return yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);

          const kept = yield* store.putProposals(
            payload.repo,
            payload.mode,
            payload.proposals,
          );

          // A repository that takes proposals as they come has each built now
          if (payload.mode === "push")
            for (const each of kept)
              yield* startProposal(store, each).pipe(
                Effect.catchTag("ProposalNotFound", Effect.die),
              );

          return kept;
        }).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      proposal: Effect.fn(function* ({ params }) {
        const worker = yield* Api.CurrentWorker;

        return yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);

          return yield* store.proposal(params.proposal);
        }).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      updateProposal: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);
          yield* store.updateProposal(params.proposal, payload);
        }).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      proposalsAsking: Effect.fn(function* () {
        const worker = yield* Api.CurrentWorker;

        return yield* store
          .proposalsAsking(worker.name)
          .pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      proposalTake: Effect.fn(function* ({ params }) {
        const worker = yield* Api.CurrentWorker;

        return {
          taken: yield* store
            .takeProposal(params.proposal, worker.name)
            .pipe(Effect.catchTag("StoreError", Effect.die)),
        };
      }),
      proposalAsked: ({ params, payload }) =>
        store
          .proposalAsked(params.proposal, payload.asked, payload.thread)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      // Only a proposal still waiting takes it, so an answer given on the
      // dashboard meanwhile isn't acted on twice
      proposalAnswer: ({ params, payload }) =>
        Effect.gen(function* () {
          const found = yield* store.proposal(params.proposal);

          if (found.state !== "waiting")
            return { taken: false, proposal: found };

          return {
            taken: true,
            proposal: yield* answerProposal(store, found, payload),
          };
        }).pipe(Effect.catchTag("StoreError", Effect.die)),
      settleSourceReview: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);
          yield* store.settleSourceReview(payload.repo, payload.sources);
        }).pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      regressionDecision: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store
          .recordRegressionDecision(params.id, worker.name, payload)
          .pipe(Effect.catchTag("StoreError", Effect.die));
      }),
      regressionDecisions: ({ query }) =>
        store.regressionDecisions(query.since, query.model).pipe(
          Effect.map((count) => ({ count })),
          Effect.orDie,
        ),
      regressionDecided: ({ query }) =>
        store.regressionDecided(query).pipe(
          Effect.map((probability) => ({
            probability: Option.getOrNull(probability),
          })),
          Effect.orDie,
        ),
      parked: () =>
        store.parked().pipe(
          Effect.map((parked) =>
            [...parked].map(([job, { reason, at, issue }]) => ({
              job,
              reason,
              at,
              issue,
            })),
          ),
          Effect.orDie,
        ),
      retry: Effect.fn(function* ({ params }) {
        const worker = yield* Api.CurrentWorker;

        return yield* Effect.gen(function* () {
          yield* store.claimed(params.id, worker.name);

          const { run } = yield* healedRun(params.id);

          // A batch's heal runs each repository it was for again, each failure
          // linked to its own retry
          const [healed = run, ...others] = yield* healedBatch(params.id, run);

          const retry = (each: Domain.Run) =>
            queue({
              job: each.job,
              trigger: "heal",
              release: each.release,
              repo: each.repo ?? null,
              command: each.command,
            });

          const queued = yield* retry(healed);

          if (Option.isSome(queued))
            yield* store.retried(params.id, queued.value.id);

          for (const other of others) {
            const again = yield* retry(other);

            if (Option.isSome(again))
              yield* store.retried(other.id, again.value.id);
          }

          return { run: Option.getOrNull(queued) };
        }).pipe(
          Effect.provideService(Store, store),
          Effect.catchTag("StoreError", Effect.die),
        );
      }),
      park: Effect.fn(function* ({ params, payload }) {
        if (Option.isNone(findJob(params.job))) {
          return yield* new Api.JobNotFound({ id: params.job });
        }

        const worker = yield* Api.CurrentWorker;

        yield* store
          .park(params.job, payload.reason, payload.issue ?? null)
          .pipe(Effect.orDie);

        yield* Effect.logWarning(`Parked ${params.job}`).pipe(
          Effect.annotateLogs({ worker: worker.name, reason: payload.reason }),
        );
      }),
      repos: ({ query }) =>
        store.repos().pipe(
          Effect.map((all) =>
            all
              .filter(
                (tracked) =>
                  query.job === undefined || tracked.jobs.includes(query.job),
              )
              .map((tracked) => tracked.repo),
          ),
          Effect.orDie,
        ),
      titles: ({ payload }) =>
        store.setTitles(payload.titles).pipe(Effect.orDie),
      names: ({ payload }) => store.setNames(payload.names).pipe(Effect.orDie),
      // The inbox's What changed is gone. A worker not yet updated, such as
      // one installed from a release, still asks: every commit reads as
      // known, so its watch job reads no more of them, and none is added.
      known: ({ payload }) => Effect.succeed({ known: payload.commits }),
      seen: () => Effect.succeed({ added: 0 }),
      timeline: ({ payload }) =>
        store.recordTimeline(payload.login, payload.items).pipe(
          Effect.map((added) => ({ added })),
          Effect.orDie,
        ),
      timelineKnown: ({ payload }) =>
        store.knownTimeline(payload.ids).pipe(
          Effect.map((known) => ({ known })),
          Effect.orDie,
        ),
      releases: ({ payload }) =>
        queueReleases(payload.releases, "release").pipe(
          Effect.map((queued) => ({ queued })),
          Effect.provideService(Store, store),
          Effect.orDie,
        ),
      attention: ({ payload }) =>
        store.recordAttention(payload).pipe(Effect.orDie),
      attentionPage: () => store.attention().pipe(Effect.orDie),
      attentionContext: ({ payload }) =>
        store.recordContext(payload).pipe(Effect.orDie),
      attentionDetail: ({ payload }) =>
        store.putAttentionDetail(payload).pipe(Effect.orDie),
      catchUpRules: ({ payload }) =>
        store.recordCatchUpRules(payload).pipe(Effect.orDie),
      catchUpPlacements: ({ payload }) =>
        store.recordPlacements(payload.placements).pipe(Effect.orDie),
      catchUpPlaced: () => store.placements().pipe(Effect.orDie),
      catchUpPage: () => store.catchUp(undefined).pipe(Effect.orDie),
      consumers: ({ payload }) =>
        store.recordConsumers(payload).pipe(Effect.orDie),
      skillChanges: () => store.skillChanges().pipe(Effect.orDie),
      skillChange: ({ params }) =>
        store
          .skillChange(params.id)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      putSkillChange: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store
          .putSkillChange(params.id, worker.name, payload)
          .pipe(Effect.orDie);
      }),
      skillChangeState: ({ params, payload }) =>
        store
          .setSkillChangeState(params.id, payload)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      skillCommand: ({ payload }) => queueSkillCommand(store, payload),
      putAssistDraft: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store
          .putAssistDraft(params.id, worker.name, payload)
          .pipe(Effect.orDie);

        yield* postOnArrival(store, bot, params.id).pipe(
          Effect.catchTag("StoreError", Effect.die),
          Effect.catchTag("AssistDraftNotFound", Effect.die),
        );
      }),
      assistDrafts: Effect.fn(function* () {
        const worker = yield* Api.CurrentWorker;

        return yield* store.waitingAssistDrafts(worker.name).pipe(Effect.orDie);
      }),
      assistTriage: ({ payload }) => triage.search(payload.terms),
      endedAssistDrafts: Effect.fn(function* () {
        const worker = yield* Api.CurrentWorker;
        const now = yield* Clock.currentTimeMillis;

        return yield* store
          .endedAssistDrafts(worker.name, now - 14 * 24 * 60 * 60 * 1000)
          .pipe(Effect.orDie);
      }),
      assistDraft: ({ params }) =>
        store
          .assistDraft(params.id)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      assistDraftThread: ({ params, payload }) =>
        store
          .setAssistDraft(params.id, { thread: payload.thread })
          .pipe(Effect.asVoid, Effect.catchTag("StoreError", Effect.die)),
      assistDraftAnswer: ({ params, payload }) =>
        answerAssist(store, bot, params.id, payload).pipe(
          Effect.catchTag("StoreError", Effect.die),
        ),
      putSkills: ({ payload }) => store.putSkills(payload).pipe(Effect.orDie),
      putRelease: ({ payload }) => store.putRelease(payload).pipe(Effect.orDie),
      release: ({ params }) =>
        store
          .release(`${params.owner}/${params.name}`)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      putTheme: Effect.fn(function* ({ payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store.putTheme(payload, worker.name).pipe(Effect.orDie);
      }),
      putPrompts: Effect.fn(function* ({ payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store
          .putPrompts(worker.name, payload.prompts)
          .pipe(Effect.orDie);
      }),
      putCheckIns: Effect.fn(function* ({ payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store
          .putCheckIns(worker.name, payload.checkIns)
          .pipe(Effect.orDie);
      }),
      sessions: Effect.fn(function* () {
        const worker = yield* Api.CurrentWorker;

        return yield* store.workerSessions(worker.name).pipe(Effect.orDie);
      }),
      putSchedules: Effect.fn(function* ({ payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store
          .putSchedules(worker.name, payload.schedules)
          .pipe(Effect.orDie);
      }),
      shepherd: () => store.shepherd.page().pipe(Effect.orDie),
      shepherdReport: Effect.fn(function* ({ payload }) {
        const worker = yield* Api.CurrentWorker;

        const reported = yield* store.shepherd
          .report(payload.prs)
          .pipe(Effect.orDie);

        if (reported.added + reported.joined + reported.ended > 0)
          yield* Effect.logInfo(
            `Shepherd: ${reported.added} new events, ${reported.joined} joined, ${reported.ended} merged or closed`,
          ).pipe(Effect.annotateLogs({ worker: worker.name }));

        yield* queueFix().pipe(
          Effect.provideService(Store, store),
          Effect.orDie,
        );

        return reported;
      }),
      shepherdClaim: Effect.fn(function* ({ params }) {
        const worker = yield* Api.CurrentWorker;

        yield* store
          .claimed(params.id, worker.name)
          .pipe(Effect.catchTag("StoreError", Effect.die), Effect.orDie);

        const claimed = yield* store.shepherd
          .claim(params.id, worker.name)
          .pipe(Effect.orDie);

        if (Option.isNone(claimed)) return null;

        yield* Effect.logInfo(
          `Shepherd: fixing ${shepherdName(claimed.value.pr)}, ${claimed.value.events.length} things to look at`,
        ).pipe(Effect.annotateLogs({ worker: worker.name, run: params.id }));

        // Another pull request may be waiting too, for another fix run
        yield* queueFix().pipe(
          Effect.provideService(Store, store),
          Effect.orDie,
        );

        return claimed.value;
      }),
      shepherdFinish: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store.shepherd.finish(params.id, payload).pipe(Effect.orDie);
        yield* Effect.logInfo(
          `Shepherd: fix ${params.id} ${payload.failed ? "failed" : `ended as ${payload.outcome ?? "nothing to do"}${payload.pushed ? ", pushed" : ""}`}${payload.stop === undefined || payload.stop === null ? "" : `, stopped: ${payload.stop}`}`,
        ).pipe(Effect.annotateLogs({ worker: worker.name }));
        yield* queueFix().pipe(
          Effect.provideService(Store, store),
          Effect.orDie,
        );
      }),
      shepherdReports: Effect.fn(function* () {
        const worker = yield* Api.CurrentWorker;

        return yield* store.shepherd.reports(worker.name).pipe(Effect.orDie);
      }),
      shepherdEnded: () => store.shepherd.ended().pipe(Effect.orDie),
      shepherdEndedTake: ({ params }) =>
        store.shepherd.takeEnded(params.id).pipe(
          Effect.map((taken) => ({ taken })),
          Effect.orDie,
        ),
      shepherdStops: Effect.fn(function* () {
        const worker = yield* Api.CurrentWorker;

        return yield* store.shepherd.stops(worker.name).pipe(Effect.orDie);
      }),
      shepherdStopAsked: ({ params, payload }) =>
        store.shepherd
          .stopAsked(params.id, payload.asked, payload.thread)
          .pipe(Effect.orDie),
      shepherdStopAnswer: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        const taken = yield* store.shepherd
          .stopAnswer(params.id, payload)
          .pipe(Effect.orDie);

        yield* Effect.logInfo(
          `Shepherd: ${taken ? (payload.resume ? "resumed" : "left stopped") : "nothing to do for"} ${params.id}, from the Inbox`,
        ).pipe(Effect.annotateLogs({ worker: worker.name }));

        // What waited while it was stopped is fixed now
        if (taken && payload.resume)
          yield* queueFix().pipe(
            Effect.provideService(Store, store),
            Effect.orDie,
          );

        return { taken };
      }),
      shepherdReported: Effect.fn(function* ({ params, payload }) {
        yield* store.shepherd
          .reported(params.id, payload.reported, payload.thread)
          .pipe(Effect.orDie);
      }),
      shepherdFixAnswer: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        const fix = yield* store.shepherd
          .answer(params.id, payload)
          .pipe(Effect.catchTag("ShepherdError", Effect.die));

        yield* Effect.logInfo(
          `Shepherd: ${payload.answer} for the held fix ${params.id}, from the Inbox`,
        ).pipe(Effect.annotateLogs({ worker: worker.name }));
        yield* queueFix().pipe(
          Effect.provideService(Store, store),
          Effect.orDie,
        );

        return fix;
      }),
      shepherdSettle: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store.shepherd.settle(params.id, payload).pipe(Effect.orDie);
        yield* Effect.logInfo(
          `Shepherd: the held fix ${params.id} ${payload.settled}${payload.note === undefined || payload.note === null ? "" : `: ${payload.note}`}`,
        ).pipe(Effect.annotateLogs({ worker: worker.name }));
        yield* queueFix().pipe(
          Effect.provideService(Store, store),
          Effect.orDie,
        );
      }),
      shepherdAnswer: Effect.fn(function* ({ params, payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* answerShepherd(params.id, payload.answer).pipe(
          Effect.provideService(Store, store),
          Effect.catchTag("ShepherdError", Effect.die),
        );
        yield* Effect.logInfo(
          `Shepherd: ${payload.answer} for ${params.id}, from a notification`,
        ).pipe(Effect.annotateLogs({ worker: worker.name }));
      }),
      answerPrompt: ({ payload }) =>
        answerPrompt(payload).pipe(
          Effect.provideService(Store, store),
          Effect.provideService(OpenCodes, opencodes),
        ),
      machineWorkers: ({ params, payload }) =>
        Machines.call(params.machine, params.op, payload.body).pipe(
          Effect.provideService(OpenCodes, opencodes),
        ),
      machineEvents: ({ params }) =>
        Effect.succeed(
          Machines.events(params.machine).pipe(
            Stream.provideService(OpenCodes, opencodes),
          ),
        ),
    });
  }),
);

/**
 * Queue a Shepherd fix when a pull request has trusted events waiting and no
 * fix under way. A fix already waiting to start is reused, and each fix run
 * takes one pull request, queueing the next as it does.
 */
const queueFix = Effect.fn("queueFix")(function* () {
  const store = yield* Store;

  if (!(yield* store.shepherd.needsFix())) return;

  yield* queue({
    job: Catalogue.shepherdFix.id,
    trigger: "event",
    release: null,
    repo: null,
  });
});

/**
 * Answer someone else's pull request joining Shepherd: remove it, or give it
 * a setting of its own, which confirms it.
 */
const answerShepherd = Effect.fn("answerShepherd")(function* (
  id: string,
  answer: Api.ShepherdAnswer["answer"],
) {
  const store = yield* Store;

  if (answer === "remove") return yield* store.shepherd.remove(id);

  yield* store.shepherd.level(id, answer);
});

/** How a Shepherd pull request reads in the server's log. */
const shepherdName = (pr: Domain.ShepherdPr) =>
  pr.number === null ? `${pr.repo} ${pr.branch}` : `${pr.repo}#${pr.number}`;

/** Shepherd's hours as its log says them, and where none was chosen. */
const hoursWords: Record<Domain.ShepherdHours | "repo" | "sites", string> = {
  work: "working hours only",
  any: "any time",
  repo: "the repository's hours",
  sites: "on its work sites' hours",
};

const ShepherdHandlers = HttpApiBuilder.group(
  Api.Api,
  "shepherd",
  Effect.fn(function* (handlers) {
    const store = yield* Store;
    const { shepherd } = store;

    /** Log what an admin did to a pull request, and return it. */
    const logged = (what: string) => (pr: Domain.ShepherdPr) =>
      Api.CurrentAdmin.pipe(
        Effect.flatMap((admin) =>
          Effect.logInfo(`Shepherd: ${what} ${shepherdName(pr)}`).pipe(
            Effect.annotateLogs({ admin: admin.name }),
          ),
        ),
        Effect.as(pr),
      );

    return handlers.handleAll({
      get: () => shepherd.page().pipe(Effect.orDie),
      events: ({ params }) =>
        shepherd
          .events(params.id)
          .pipe(Effect.catchTag("ShepherdError", Effect.die)),
      fixes: ({ params }) =>
        shepherd
          .fixes(params.id)
          .pipe(Effect.catchTag("ShepherdError", Effect.die)),
      add: ({ payload }) =>
        shepherd.add(payload).pipe(
          Effect.orDie,
          Effect.flatMap(logged("looking after")),
          // Read at once rather than within the next 5 minutes
          Effect.tap(() =>
            queue({
              job: Catalogue.shepherd.id,
              trigger: "manual",
              release: null,
              repo: null,
            }).pipe(Effect.orDie),
          ),
        ),
      remove: Effect.fn(function* ({ params }) {
        const pr = yield* shepherd
          .pr(params.id)
          .pipe(Effect.catchTag("ShepherdError", Effect.die));

        yield* shepherd
          .remove(params.id)
          .pipe(Effect.catchTag("ShepherdError", Effect.die));
        yield* logged("removed")(pr);
      }),
      level: ({ params, payload }) =>
        shepherd
          .level(params.id, payload.setting)
          .pipe(
            Effect.catchTag("ShepherdError", Effect.die),
            Effect.flatMap(
              logged(`set ${payload.setting ?? "the repository's setting"} on`),
            ),
          ),
      stop: ({ params, payload }) =>
        shepherd
          .stop(params.id, payload.reason ?? "Stopped by you")
          .pipe(
            Effect.catchTag("ShepherdError", Effect.die),
            Effect.flatMap(logged("stopped")),
          ),
      resume: ({ params }) =>
        shepherd.resume(params.id).pipe(
          Effect.catchTag("ShepherdError", Effect.die),
          Effect.flatMap(logged("resumed")),
          // What waited while it was stopped is fixed now
          Effect.tap(() =>
            queueFix().pipe(Effect.provideService(Store, store), Effect.orDie),
          ),
        ),
      hold: Effect.fn(function* ({ params, payload }) {
        const held = yield* shepherd
          .hold(params.id, payload.session)
          .pipe(Effect.catchTag("ShepherdError", Effect.die));

        for (const layer of held.layers)
          yield* logged(`held for ${payload.session}`)(layer);

        return held;
      }),
      release: Effect.fn(function* ({ payload }) {
        const released = yield* shepherd
          .release(payload.session)
          .pipe(Effect.catchTag("ShepherdError", Effect.die));

        for (const pr of released)
          yield* logged(`let go for ${payload.session}`)(pr);

        // What waited while they were held is fixed now
        if (released.length > 0)
          yield* queueFix().pipe(
            Effect.provideService(Store, store),
            Effect.orDie,
          );

        return released;
      }),
      answer: Effect.fn(function* ({ params, payload }) {
        const admin = yield* Api.CurrentAdmin;

        const fix = yield* shepherd
          .answer(params.run, payload)
          .pipe(Effect.catchTag("ShepherdError", Effect.die));

        yield* Effect.logInfo(
          `Shepherd: ${payload.answer} for the held fix ${params.run}`,
        ).pipe(Effect.annotateLogs({ admin: admin.name }));
        // Sent back, the next fix can start now
        yield* queueFix().pipe(
          Effect.provideService(Store, store),
          Effect.orDie,
        );

        return fix;
      }),
      hours: ({ params, payload }) =>
        shepherd
          .hours(params.id, payload.hours)
          .pipe(
            Effect.catchTag("ShepherdError", Effect.die),
            Effect.flatMap(
              logged(`set ${hoursWords[payload.hours ?? "repo"]} on`),
            ),
          ),
      repoHours: Effect.fn(function* ({ params, payload }) {
        const admin = yield* Api.CurrentAdmin;

        const saved = yield* shepherd
          .setRepoHours(`${params.owner}/${params.name}`, payload.hours)
          .pipe(Effect.orDie);

        yield* Effect.logInfo(
          `Shepherd: ${saved.repo} is ${hoursWords[saved.hours ?? "sites"]}`,
        ).pipe(Effect.annotateLogs({ admin: admin.name }));

        return saved;
      }),
      pause: Effect.fn(function* ({ payload }) {
        const admin = yield* Api.CurrentAdmin;
        const paused = yield* shepherd.pause(payload.paused).pipe(Effect.orDie);

        yield* Effect.logInfo(
          `Shepherd: ${paused ? "paused" : "carrying on"}`,
        ).pipe(Effect.annotateLogs({ admin: admin.name }));

        // Carrying on, what waited is fixed now
        if (!paused)
          yield* queueFix().pipe(
            Effect.provideService(Store, store),
            Effect.orDie,
          );

        return { paused };
      }),
      repo: Effect.fn(function* ({ params, payload }) {
        const admin = yield* Api.CurrentAdmin;

        const saved = yield* shepherd
          .setRepo(`${params.owner}/${params.name}`, payload.setting)
          .pipe(Effect.orDie);

        yield* Effect.logInfo(
          `Shepherd: ${saved.repo} is ${saved.setting}${saved.chosen ? "" : ", where it starts"}`,
        ).pipe(Effect.annotateLogs({ admin: admin.name }));

        return saved;
      }),
    });
  }),
);

/** The commands that run as a job of their own rather than the command job. */
const commandJobs: Partial<Record<Domain.Command["kind"], string>> = {
  change: Catalogue.change.id,
  assist: Catalogue.assist.id,
  "catch-up": Catalogue.catchUp.id,
  "wiki-survey": Catalogue.wikiSurvey.id,
  report: Catalogue.report.id,
};

/** Queue a `skill-*` command as a run of the skill-change job. */
const queueSkillCommand = (store: Store["Service"], command: Domain.Command) =>
  store
    .queueRun({
      job: Catalogue.skillChange.id,
      trigger: "manual",
      release: null,
      command,
    })
    .pipe(
      Effect.tap((run) =>
        Effect.logInfo(`Queued ${command.kind}`).pipe(
          Effect.annotateLogs({ run: run.id }),
        ),
      ),
      Effect.orDie,
    );

/**
 * Act on your answer to a held draft: approve posts it as the bot, unless its
 * issue or pull request changed since it was drafted, revise queues a redraft
 * with your note, drop ends it, and delete removes a comment that was posted
 * straight away. A draft that isn't waiting any more is
 * returned as it is, so an answer read twice doesn't post twice.
 */
export const answerAssist = Effect.fn("answerAssist")(function* (
  store: Store["Service"],
  bot: Bot["Service"],
  id: string,
  answer: Api.AssistAnswer,
) {
  const draft = yield* store.assistDraft(id);

  // Delete is for a comment already posted straight away, once
  if (answer.answer === "delete") {
    if (draft.state !== "posted") return { draft, run: null };

    yield* bot.remove(draft);

    yield* store.setAssistDraft(id, {
      state: "dropped",
      from: ["posted"],
      note: "You deleted it after it was posted",
    });

    return { draft: yield* store.assistDraft(id), run: null };
  }

  if (draft.state !== "waiting") return { draft, run: null };

  if (answer.answer === "drop") {
    yield* store.setAssistDraft(id, {
      state: "dropped",
      note: "You dropped it",
    });

    return { draft: yield* store.assistDraft(id), run: null };
  }

  if (answer.answer === "revise") {
    const run = yield* store.queueAssist({
      kind: "assist",
      url: draft.url,
      ask: draft.ask,
      ...agentOf(yield* store.run(draft.run).pipe(Effect.option)),
      revise: { draft: id, note: answer.note },
    });

    yield* store.setAssistDraft(id, { state: "revised", note: answer.note });

    return { draft: yield* store.assistDraft(id), run: run.id };
  }

  // A draft can wait days for you, so unless you've been asked already, the
  // issue or pull request is read again: what changed since its run read it
  // leaves the draft waiting, to ask you again
  if (answer.anyway !== true) {
    const since = Option.match(
      yield* store.run(draft.run).pipe(Effect.option),
      {
        onNone: () => draft.at,
        onSome: ({ startedAt }) => startedAt ?? draft.at,
      },
    );

    const changed = yield* bot.changes(draft, since);

    if (changed.length > 0) return { draft, run: null, changed };
  }

  // Taken first, so a second answer finds it posting and leaves it
  if (!(yield* store.setAssistDraft(id, { state: "posting" })))
    return { draft: yield* store.assistDraft(id), run: null };

  const media = yield* store.assistMedia(id);
  const posted = yield* bot.post(draft, media).pipe(Effect.result);

  if (Result.isFailure(posted)) {
    yield* store.setAssistDraft(id, {
      state: "failed",
      from: ["posting"],
      note: posted.failure.reason,
    });

    return yield* posted.failure;
  }

  yield* store.setAssistDraft(id, {
    state: "posted",
    from: ["posting"],
    comment: posted.success,
  });

  yield* Effect.logInfo("Posted an assist draft").pipe(
    Effect.annotateLogs({ draft: id, comment: posted.success }),
  );

  return { draft: yield* store.assistDraft(id), run: null };
});

/**
 * Post a new draft straight away when the bot's rule allows it (your own
 * repository, an issue or pull request you opened) and its run didn't say
 * hold. A post that fails leaves it waiting for your approval, with why, so
 * you're still asked rather than it failing.
 */
export const postOnArrival = Effect.fn("postOnArrival")(function* (
  store: Store["Service"],
  bot: Bot["Service"],
  id: string,
) {
  const draft = yield* store.assistDraft(id);
  const run = yield* store.run(draft.run).pipe(Effect.option);

  const held = Option.match(run, {
    onNone: () => false,
    onSome: ({ command }) =>
      command?.kind === "assist" && command.hold === true,
  });

  if (held) return draft;

  const allowed = yield* bot
    .mayPostNow(draft)
    .pipe(
      Effect.catchTag("AssistPostError", (error) =>
        Effect.logWarning(
          `Couldn't tell whether to post ${draft.url} straight away: ${error.reason}`,
        ).pipe(Effect.as(false)),
      ),
    );

  if (!allowed) return draft;

  if (!(yield* store.setAssistDraft(id, { state: "posting" }))) return draft;

  const posted = yield* bot
    .post(draft, yield* store.assistMedia(id))
    .pipe(Effect.result);

  yield* Result.isFailure(posted)
    ? store.setAssistDraft(id, {
        state: "waiting",
        from: ["posting"],
        note: `Couldn't post it straight away: ${posted.failure.reason}`,
      })
    : store.setAssistDraft(id, {
        state: "posted",
        from: ["posting"],
        comment: posted.success,
      });

  yield* Effect.logInfo(
    Result.isFailure(posted)
      ? "Couldn't post an assist draft straight away, so it waits"
      : "Posted an assist draft straight away",
  ).pipe(Effect.annotateLogs({ draft: id }));

  return yield* store.assistDraft(id);
});

/** The agent and evidence the draft's own run had, so a redraft keeps them. */
const agentOf = (run: Option.Option<Domain.Run>) =>
  Option.match(run, {
    onNone: () => ({}),
    onSome: ({ command }) =>
      command?.kind === "assist"
        ? {
            ...(command.agent !== undefined && { agent: command.agent }),
            ...(command.evidence !== undefined && {
              evidence: command.evidence,
            }),
            ...(command.hold === true && { hold: true }),
          }
        : {},
  });

const CatchUpHandlers = HttpApiBuilder.group(
  Api.Api,
  "catchUp",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    return handlers.handleAll({
      get: ({ query }) => store.catchUp(query.from).pipe(Effect.orDie),
      caughtUp: ({ payload }) => store.caughtUp(payload).pipe(Effect.orDie),
      refresh: Effect.fn(function* () {
        const now = yield* Clock.currentTimeMillis;
        const page = yield* store.catchUp(undefined).pipe(Effect.orDie);

        const unchecked =
          page.unsorted ||
          page.sections.some((section) =>
            section.groups.some((group) => group.unchecked),
          );

        // Activity read in the last minute is as new as it gets
        const wanted = [
          {
            job: Catalogue.timeline.id,
            stale: (last: Domain.Run) =>
              last.finishedAt === null || now - last.finishedAt > 60_000,
            command: undefined,
          },
          ...(unchecked
            ? [
                {
                  job: Catalogue.catchUp.id,
                  stale: () => true,
                  command: { kind: "catch-up" as const, worker: null },
                },
              ]
            : []),
        ];

        const runs: Array<Domain.Run> = [];

        for (const { job, stale, command } of wanted) {
          const [last] = yield* store
            .runs({ job, limit: 1 })
            .pipe(Effect.orDie);

          if (last?.state === "queued" || last?.state === "running") {
            runs.push(last);

            continue;
          }

          if (last !== undefined && !stale(last)) continue;

          const run = yield* store
            .queueRun({
              job,
              trigger: "manual",
              release: null,
              ...(command !== undefined && { command }),
            })
            .pipe(Effect.orDie);

          yield* Effect.logInfo(`Queued ${job} for Catch up`).pipe(
            Effect.annotateLogs({ run: run.id }),
          );
          runs.push(run);
        }

        return runs;
      }),
    });
  }),
);

const AttentionHandlers = HttpApiBuilder.group(
  Api.Api,
  "attention",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    return handlers.handleAll({
      get: () => store.attention().pipe(Effect.orDie),
      looked: () => store.looked().pipe(Effect.orDie),
      refresh: Effect.fn(function* () {
        const job = Catalogue.attention.id;
        const now = yield* Clock.currentTimeMillis;
        const [last] = yield* store.runs({ job, limit: 1 }).pipe(Effect.orDie);

        const fresh =
          last !== undefined &&
          (last.state === "queued" ||
            last.state === "running" ||
            now - (last.finishedAt ?? last.queuedAt) < Api.attentionRefreshMs);

        if (fresh) return { run: null };

        // Like the schedule, this leaves a paused or parked job alone
        const queued = yield* queue({
          job,
          trigger: "schedule",
          release: null,
        }).pipe(Effect.provideService(Store, store), Effect.orDie);

        return { run: Option.getOrNull(queued) };
      }),
      command: ({ payload }) =>
        payload.kind.startsWith("skill-")
          ? queueSkillCommand(store, payload)
          : payload.kind === "assist"
            ? // One per URL: an assist already going there is the answer
              store.queueAssist(payload).pipe(
                Effect.tap((run) =>
                  Effect.logInfo("Queued assist").pipe(
                    Effect.annotateLogs({ run: run.id, url: payload.url }),
                  ),
                ),
                Effect.orDie,
              )
            : store
                .queueRun({
                  job: commandJobs[payload.kind] ?? Catalogue.command.id,
                  trigger: "manual",
                  release: null,
                  command: payload,
                  // A survey shows on the runs of the repository it surveys
                  ...(payload.kind === "wiki-survey" && { repo: payload.repo }),
                })
                .pipe(
                  Effect.tap((run) =>
                    Effect.logInfo(`Queued ${payload.kind}`).pipe(
                      Effect.annotateLogs({ run: run.id }),
                    ),
                  ),
                  // The page shows it read now, not after the next collection
                  Effect.tap(() =>
                    payload.kind === "mark-read"
                      ? store.markAttentionRead(payload.thread)
                      : Effect.void,
                  ),
                  Effect.orDie,
                ),
      detail: Effect.fn(function* ({ query }) {
        const { fingerprint, detail } = yield* store
          .attentionDetail(query.url)
          .pipe(Effect.orDie);

        if (fingerprint === null) return { detail: null, refreshing: false };

        if (detail?.fingerprint === fingerprint) {
          return { detail, refreshing: false };
        }

        // None yet, or from before its last change: a worker reads it again,
        // unless one is already; a waiting ask is reused when queued
        const recent = yield* store
          .runs({ job: Catalogue.command.id, limit: 50 })
          .pipe(Effect.orDie);

        const reading = recent.some(
          (run) =>
            run.state === "running" &&
            run.command?.kind === "attention-detail" &&
            run.command.url === query.url &&
            run.command.fingerprint === fingerprint,
        );

        if (!reading) {
          yield* store
            .queueRun({
              job: Catalogue.command.id,
              trigger: "manual",
              release: null,
              command: {
                kind: "attention-detail",
                url: query.url,
                fingerprint,
              },
            })
            .pipe(Effect.orDie);
        }

        return { detail, refreshing: true };
      }),
      hide: ({ payload }) =>
        store.hideAttention(payload.url, payload.hide).pipe(Effect.orDie),
      comment: Effect.fn(function* ({ payload }) {
        const comment = yield* store
          .commentAttention(payload)
          .pipe(Effect.orDie);

        // The agent reads it on its next run, so start one unless it's queued
        const job = Catalogue.attentionContext.id;
        const [last] = yield* store.runs({ job, limit: 1 }).pipe(Effect.orDie);

        if (last?.state !== "queued") {
          yield* queue({ job, trigger: "manual", release: null }).pipe(
            Effect.provideService(Store, store),
            Effect.orDie,
          );
        }

        return comment;
      }),
    });
  }),
);

const ReposHandlers = HttpApiBuilder.group(
  Api.Api,
  "repos",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    return handlers.handleAll({
      list: () => store.repos().pipe(Effect.orDie),
      track: Effect.fn(function* ({ params, payload }) {
        const admin = yield* Api.CurrentAdmin;
        const repo = `${params.owner}/${params.name}`;
        const tracked = Catalogue.jobs.filter((job) => job.tracked);

        const unknown = (payload.jobs ?? []).filter(
          (id) => !tracked.some((job) => job.id === id),
        );

        if (unknown.length > 0) {
          return yield* new Api.UntrackedJobs({ jobs: unknown });
        }

        const jobs = [
          ...new Set(payload.jobs ?? tracked.map((job) => job.id)),
        ].toSorted();

        const saved = yield* store.track(repo, jobs).pipe(Effect.orDie);

        yield* Effect.logInfo(`Tracked ${saved.repo}`).pipe(
          Effect.annotateLogs({ admin: admin.name, jobs: jobs.join(",") }),
        );

        return saved;
      }),
      rename: Effect.fn(function* ({ params, payload }) {
        const admin = yield* Api.CurrentAdmin;
        const repo = `${params.owner}/${params.name}`;

        const renamed = yield* store
          .rename(repo, payload.name)
          .pipe(Effect.orDie);

        if (Option.isNone(renamed)) {
          return yield* new Api.RepoNotTracked({ repo });
        }

        yield* Effect.logInfo(
          payload.name === null
            ? `Cleared the name of ${renamed.value.repo}`
            : `Named ${renamed.value.repo} ${payload.name}`,
        ).pipe(Effect.annotateLogs({ admin: admin.name }));

        return renamed.value;
      }),
      untrack: Effect.fn(function* ({ params }) {
        const admin = yield* Api.CurrentAdmin;
        const repo = `${params.owner}/${params.name}`;

        if (!(yield* store.untrack(repo).pipe(Effect.orDie))) {
          return yield* new Api.RepoNotTracked({ repo });
        }

        yield* Effect.logInfo(`Stopped tracking ${repo}`).pipe(
          Effect.annotateLogs({ admin: admin.name }),
        );
      }),
    });
  }),
);

/**
 * The Skills page's actions: each looks the change up first, so one that's
 * gone is a 404, then queues its `skill-*` command or moves it on.
 */
const SkillsHandlers = HttpApiBuilder.group(
  Api.Api,
  "skills",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    const change = (id: string) =>
      store.skillChange(id).pipe(Effect.catchTag("StoreError", Effect.die));

    return handlers.handleAll({
      get: () => store.skillsPage().pipe(Effect.orDie),
      approve: Effect.fn(function* ({ params }) {
        yield* change(params.id);
        yield* store
          .setSkillChangeState(params.id, { state: "applying" })
          .pipe(Effect.catchTag("StoreError", Effect.die));

        return yield* queueSkillCommand(store, {
          kind: "skill-approve",
          change: params.id,
        });
      }),
      revise: Effect.fn(function* ({ params, payload }) {
        const found = yield* change(params.id);

        return yield* queueSkillCommand(store, {
          kind: "skill-revise",
          change: params.id,
          comment: payload.comment,
          worker: payload.here ? found.worker : null,
        });
      }),
      drop: ({ params }) =>
        store
          .setSkillChangeState(params.id, { state: "dropped" })
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      open: Effect.fn(function* ({ params }) {
        const found = yield* change(params.id);

        return yield* queueSkillCommand(store, {
          kind: "skill-open",
          change: params.id,
          worker: found.worker,
        });
      }),
      request: ({ payload }) =>
        queueSkillCommand(store, {
          kind: "skill-start",
          repo: payload.repo,
          title: payload.skill,
          skills: [payload.skill],
          work: "request",
          reason: payload.prompt,
        }),
    });
  }),
);

/**
 * The Releases page's actions. Each is bound to the comparison the page
 * showed, so one read again since, or changed by a choice, is refused.
 */
const ReleasesHandlers = HttpApiBuilder.group(
  Api.Api,
  "releases",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    /** The repository's entry, as long as it still shows `snapshot`. */
    const shown = Effect.fnUntraced(function* (repo: string, snapshot: string) {
      const entry = yield* store
        .release(repo)
        .pipe(Effect.catchTag("StoreError", Effect.die));

      if (entry.snapshot?.id !== snapshot)
        return yield* new Api.ReleaseStale({
          repo,
          reason: "The comparison changed since the page was read; look again",
        });

      return entry;
    });

    const queueCommand = (
      job: Domain.JobId,
      repo: string,
      command: Domain.Command,
    ) =>
      store
        .queueRun({ job, trigger: "manual", release: null, repo, command })
        .pipe(
          Effect.tap((run) =>
            Effect.logInfo(`Queued ${command.kind} for ${repo}`).pipe(
              Effect.annotateLogs({ run: run.id }),
            ),
          ),
          Effect.orDie,
        );

    return handlers.handleAll({
      get: () => store.releasesPage().pipe(Effect.orDie),
      review: ({ params, payload }) =>
        store
          .reviewRelease(
            `${params.owner}/${params.name}`,
            payload.snapshot,
            payload.targets,
            payload.impact,
          )
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      refresh: Effect.fn(function* ({ params }) {
        const repo = `${params.owner}/${params.name}`;

        yield* store
          .release(repo)
          .pipe(Effect.catchTag("StoreError", Effect.die));

        return yield* store
          .queueRun({
            job: Catalogue.unreleased.id,
            trigger: "manual",
            release: null,
            repo,
          })
          .pipe(Effect.orDie);
      }),
      agent: Effect.fn(function* ({ params, payload }) {
        const repo = `${params.owner}/${params.name}`;

        yield* shown(repo, payload.snapshot);

        return yield* queueCommand(Catalogue.command.id, repo, {
          kind: "release-agent",
          worker: payload.worker,
          repo,
          snapshot: payload.snapshot,
        });
      }),
    });
  }),
);

/** Rendered exports kept for a while, keyed by entry (which never changes) and the report's last edit. */
const exportCache = new Map<string, string>();

const exportCacheSize = 24;

/** A rendering from the cache, made and kept, the oldest dropped, when it isn't there. */
const cachedExport = (key: string, render: () => string) => {
  const kept = exportCache.get(key);

  if (kept !== undefined) return kept;

  const made = render();

  exportCache.set(key, made);

  if (exportCache.size > exportCacheSize)
    exportCache.delete(exportCache.keys().next().value ?? key);

  return made;
};

/** One entry of a report (the latest by default) as a file to save in `format`. */
export const reportExport = Effect.fn("Server.reportExport")(function* (
  id: Reports.ReportId,
  entryId: string | undefined,
  format: "html" | "md",
) {
  const store = yield* Store;

  const { definition, entry } = yield* store.reports
    .get(id, entryId)
    .pipe(Effect.catchTag("ReportsError", Effect.die));

  if (entry === null) return yield* new Api.ReportNotFound({ id });

  const body =
    format === "md"
      ? entry.markdown
      : cachedExport(`${entry.id}:${definition.updatedAt}`, () =>
          renderReportHtml({
            title: definition.title,
            description: definition.description,
            date: new Date(entry.at).toISOString().slice(0, 10),
            summary: entry.summary,
            summaryModel: entry.summaryModel,
            markdown: entry.markdown,
            data: entry.data,
          }),
        );

  return { body, name: reportFileName(id, entry.at, format) };
});

/** A report export as the API answers it: the text, saved under its own name. */
const asReportFile = (file: { readonly body: string; readonly name: string }) =>
  HttpApiSchema.withHeaders({
    body: file.body,
    headers: {
      "content-disposition": `attachment; filename="${file.name}"`,
    },
  });

const ReportsHandlers = HttpApiBuilder.group(
  Api.Api,
  "reports",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    return handlers.handleAll({
      list: () => store.reports.list().pipe(Effect.orDie),
      get: ({ params, query }) =>
        store.reports
          .get(params.id, query.entry)
          .pipe(Effect.catchTag("ReportsError", Effect.die)),
      create: ({ payload }) =>
        store.reports
          .create(payload)
          .pipe(Effect.catchTag("ReportsError", Effect.die)),
      update: ({ params, payload }) =>
        store.reports
          .update(params.id, payload)
          .pipe(Effect.catchTag("ReportsError", Effect.die)),
      remove: ({ params }) =>
        store.reports
          .remove(params.id)
          .pipe(Effect.catchTag("ReportsError", Effect.die)),
      exportHtml: ({ params, query }) =>
        reportExport(params.id, query.entry, "html").pipe(
          Effect.map(asReportFile),
          Effect.provideService(Store, store),
        ),
      exportMarkdown: ({ params, query }) =>
        reportExport(params.id, query.entry, "md").pipe(
          Effect.map(asReportFile),
          Effect.provideService(Store, store),
        ),
      run: Effect.fn(function* ({ params }) {
        yield* store.reports
          .get(params.id)
          .pipe(Effect.catchTag("ReportsError", Effect.die));

        return yield* store
          .queueRun({
            job: Catalogue.report.id,
            trigger: "manual",
            release: null,
            command: { kind: "report", reportId: params.id },
          })
          .pipe(Effect.orDie);
      }),
    });
  }),
);

const NotesHandlers = HttpApiBuilder.group(
  Api.Api,
  "notes",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    return handlers.handleAll({
      list: () => store.notes().pipe(Effect.orDie),
      add: ({ payload }) => store.addNote(payload).pipe(Effect.orDie),
      edit: ({ params, payload }) =>
        store
          .editNote(params.id, payload)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      remove: ({ params }) =>
        store
          .removeNote(params.id)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      stale: ({ params, payload }) =>
        store
          .staleNote(params.id, {
            reason: payload.reason,
            run: payload.run ?? null,
          })
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      keep: ({ params }) =>
        store
          .staleNote(params.id, null)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
    });
  }),
);

const TasksHandlers = HttpApiBuilder.group(
  Api.Api,
  "tasks",
  Effect.fn(function* (handlers) {
    const store = yield* Store;
    const chat = yield* Chat;
    const chats = yield* Chats;
    const opencodes = yield* OpenCodes;

    return handlers.handleAll({
      list: ({ query }) => store.tasks(query.all === "true").pipe(Effect.orDie),
      sessions: () =>
        store.tasks(true).pipe(
          Effect.orDie,
          Effect.flatMap((list) =>
            chat.resolveSessions(
              list.flatMap((task) =>
                task.links
                  .filter((link) => link.kind === "session")
                  .map((link) => link.ref),
              ),
            ),
          ),
        ),
      get: ({ params }) =>
        store.task(params.id).pipe(Effect.catchTag("StoreError", Effect.die)),
      add: ({ payload }) => store.addTask(payload).pipe(Effect.orDie),
      capture: ({ payload }) =>
        captureTask(payload).pipe(
          Effect.provideService(Store, store),
          Effect.provideService(Chat, chat),
        ),
      edit: ({ params, payload }) =>
        store
          .editTask(params.id, payload)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      link: ({ params, payload }) =>
        store
          .linkTask(params.id, payload)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      unlink: ({ params, payload }) =>
        store
          .unlinkTask(params.id, payload)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
      take: ({ params, payload }) =>
        Effect.gen(function* () {
          const target = yield* store
            .task(params.id)
            .pipe(Effect.catchTag("StoreError", Effect.die));

          if (Domain.taskEnded(target.state))
            return yield* new Api.TakeRefused({
              message: `Task ${target.id} has ended; take it on under an open task`,
            });

          const machine =
            payload.machine === undefined || payload.machine === null
              ? opencodes.local
              : payload.machine;

          const chat = yield* chats.on(machine);

          const found = yield* chat.get(
            payload.kind === "pane" ? `pane:${payload.ref}` : payload.ref,
          );

          const refused = TakeOn.refusalOf(found);

          if (refused !== null)
            return yield* new Api.TakeRefused({ message: refused });

          if (found.session?.id !== payload.ref && payload.kind === "session")
            return yield* new Api.TakeRefused({
              message: `${payload.ref} isn't a session on ${machine}`,
            });

          const taken = yield* store
            .takeTask(params.id, {
              link: {
                kind: payload.kind,
                ref: payload.ref,
                machine: machine === opencodes.local ? null : machine,
              },
              coordinator: payload.coordinator,
            })
            .pipe(Effect.catchTag("StoreError", Effect.die));

          return { ...taken, catchUp: TakeOn.catchUpOf(found) };
        }),
      remove: ({ params }) =>
        store
          .removeTask(params.id)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
    });
  }),
);

/** The chat with the general agent, which OpenCode's service on this machine runs. */
const ChatHandlers = HttpApiBuilder.group(
  Api.Api,
  "chat",
  Effect.fn(function* (handlers) {
    const chats = yield* Chats;
    const moves = yield* Moves;

    return handlers.handleAll({
      get: ({ query }) =>
        Effect.flatMap(chats.on(query.machine), (chat) =>
          chat.get(query.session, query.limit),
        ),
      moves: () => moves.list,
      move: ({ payload }) => moves.start(payload),
      moveAll: ({ payload }) => moves.startAll(payload),
      cancelMove: ({ params }) => moves.cancel(params.id),
      sessions: ({ query }) =>
        chats.listAllSessions({
          ...(query.machine !== undefined && { machine: query.machine }),
          ...(query.project !== undefined && { project: query.project }),
          ...(query.archived === "true" && { includeArchived: true }),
          ...(query.search !== undefined && { search: query.search }),
        }),
      createSession: ({ payload }) =>
        Effect.flatMap(chats.on(payload.machine), (chat) =>
          chat.createSession(payload),
        ),
      renameSession: ({ params, payload, query }) =>
        Effect.flatMap(chats.on(query.machine), (chat) =>
          chat.renameSession(params.id, payload.title),
        ),
      archiveSessions: ({ payload }) => chats.archiveSessions(payload.sessions),
      models: ({ query }) =>
        Effect.flatMap(chats.on(query.machine), (chat) => chat.models),
      send: ({ payload }) =>
        Effect.flatMap(chats.on(payload.machine), (chat) =>
          chat.send(payload),
        ).pipe(Effect.asVoid),
      setModel: ({ payload }) =>
        Effect.flatMap(chats.on(payload.machine), (chat) =>
          chat.setModel(payload.model, payload.session),
        ),
      compact: ({ payload }) =>
        Effect.flatMap(chats.on(payload.machine), (chat) =>
          chat.compact(payload.session),
        ),
      stop: ({ payload }) =>
        Effect.flatMap(chats.on(payload.machine), (chat) =>
          chat.stop(payload.session),
        ),
      events: ({ query }) => Effect.succeed(chats.events(query.targets)),
    });
  }),
);

/** Which machines are online, and a coordinator's headless workers on each. */
const MachinesHandlers = HttpApiBuilder.group(
  Api.Api,
  "machines",
  Effect.fn(function* (handlers) {
    const opencodes = yield* OpenCodes;

    return handlers.handleAll({
      online: () =>
        Effect.map(opencodes.online, (online) => ({
          local: opencodes.local,
          online,
        })),
      workers: ({ params, payload }) =>
        Machines.call(params.machine, params.op, payload.body).pipe(
          Effect.provideService(OpenCodes, opencodes),
        ),
    });
  }),
);

/** Open GitHub issues across tracked repositories, and launching one in the general agent. */
const IssuesHandlers = HttpApiBuilder.group(
  Api.Api,
  "issues",
  Effect.fn(function* (handlers) {
    const issues = yield* Issues;

    return handlers.handleAll({
      list: ({ query }) =>
        issues.list({
          ...(query.repo !== undefined && { repo: query.repo }),
          ...(query.owner !== undefined && { owner: query.owner }),
          ...(query.refresh === "true" && { refresh: true }),
        }),
      viewer: () => issues.viewer,
      launch: ({ payload }) => issues.launch(payload),
    });
  }),
);

/** The Inboxes Upkeep is connected to, and the general agent's Inbox tools. */
const InboxHandlers = HttpApiBuilder.group(
  Api.Api,
  "inbox",
  Effect.fn(function* (handlers) {
    const inbox = yield* Inbox;

    const path = (kind: "threads" | "messages", target: string, end = "") =>
      `/${kind}/${encodeURIComponent(target)}${end}`;

    return handlers.handleAll({
      pairings: () => inbox.pairings,
      pair: ({ payload }) => inbox.pair(payload.link),
      unpair: ({ params }) => inbox.unpair(params.id),
      threads: ({ params }) => inbox.threads(params.id),
      thread: ({ params }) =>
        inbox.read(params.id, path("threads", params.target)),
      seen: ({ params, payload }) =>
        inbox.write(
          params.id,
          path("threads", params.target, "/seen"),
          payload,
        ),
      picks: ({ params, payload }) =>
        inbox.write(
          params.id,
          path("messages", params.target, "/picks"),
          payload,
        ),
      reply: ({ params, payload }) =>
        inbox.write(
          params.id,
          path("messages", params.target, "/reply"),
          payload,
        ),
      resolve: ({ params, payload }) =>
        inbox.write(
          params.id,
          path("messages", params.target, "/resolve"),
          payload,
        ),
      quickAnswer: ({ params, payload }) =>
        inbox.quickAnswer(params.id, payload),
      agent: ({ params, payload }) => inbox.agent(params.action, payload),
    });
  }),
);

/** A proposal's text cut to fit a wiki entry beside the rest. */
const clipped = (text: string, length: number) =>
  text.length <= length ? text : `${text.slice(0, length - 1)}…`;

/**
 * File an answer to a proposal in the wiki's decisions, on the page of the
 * source it came from, so later reviews know what was decided and why.
 */
const recordDecision = Effect.fn(function* (
  store: Store["Service"],
  proposal: Domain.Proposal,
  picked: string,
  note: string | null,
) {
  const day = new Date(yield* Clock.currentTimeMillis)
    .toISOString()
    .slice(0, 10);

  yield* store.addWikiEntry({
    about: proposal.source ?? proposal.repo,
    text: [
      `Decision on ${day} for ${proposal.repo}: ${proposal.title}.`,
      "Choices: Start it in Upkeep, Start it locally, Request changes, Drop, Not now.",
      `Picked: ${picked}.`,
      `Why: ${note ?? "no reason given"}.`,
      `What it proposed: ${clipped(proposal.why, 2500)}`,
      `How: ${clipped(proposal.how, 2500)}`,
      ...(proposal.tradeOffs === null
        ? []
        : [`Trade-offs: ${clipped(proposal.tradeOffs, 1000)}`]),
    ].join("\n"),
    links: [],
    repos: [proposal.repo],
  });

  yield* store.queueRun({
    job: Catalogue.wiki.id,
    trigger: "manual",
    release: null,
    command: null,
  });
});

/**
 * Start a proposal in Upkeep: a held patch lands, and anything else has an
 * agent build it.
 */
const startProposal = Effect.fn(function* (
  store: Store["Service"],
  proposal: Domain.Proposal,
) {
  const applying = proposal.patch !== null;

  yield* store.queueRun({
    job: Catalogue.proposal.id,
    trigger: "manual",
    release: null,
    command: {
      kind: applying ? "proposal-apply" : "proposal-build",
      proposal: proposal.id,
    },
  });

  return yield* store.updateProposal(proposal.id, {
    state: applying ? "applying" : "building",
  });
});

/**
 * Your answer to a proposal, from the dashboard, an agent or its Inbox
 * question. Approve starts it in Upkeep, local keeps it for you to build,
 * revise has an agent rewrite it, and drop and later end it or put it off;
 * every answer but revise is filed in the wiki's decisions.
 */
const answerProposal = Effect.fn(function* (
  store: Store["Service"],
  found: Domain.Proposal,
  payload: Api.ProposalAnswer,
) {
  const note = payload.note ?? null;

  switch (payload.answer) {
    case "approve": {
      const started = yield* startProposal(store, found);

      yield* recordDecision(store, found, "Start it in Upkeep", note);

      return note === null
        ? started
        : yield* store.updateProposal(found.id, { note });
    }

    case "local": {
      const approved = yield* store.updateProposal(found.id, {
        state: "approved",
        note,
      });

      yield* recordDecision(store, found, "Start it locally", note);

      return approved;
    }

    case "revise":
      yield* store.queueRun({
        job: Catalogue.proposal.id,
        trigger: "manual",
        release: null,
        command: {
          kind: "proposal-revise",
          proposal: found.id,
          comment: note ?? "Rewrite it more clearly",
        },
      });

      return found;

    case "drop": {
      const dropped = yield* store.updateProposal(found.id, {
        state: "dropped",
        note,
      });

      yield* recordDecision(store, found, "Drop", note);

      return dropped;
    }

    case "later": {
      const days = payload.days ?? 90;
      const now = yield* Clock.currentTimeMillis;

      const later = yield* store.updateProposal(found.id, {
        state: "later",
        note,
        until: now + days * 24 * 60 * 60 * 1000,
      });

      yield* recordDecision(store, found, `Not now, for ${days} days`, note);

      return later;
    }
  }
});

/** Your answers to proposals on the dashboard or through an agent. */
const ProposalsHandlers = HttpApiBuilder.group(
  Api.Api,
  "proposals",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    return handlers.handleAll({
      list: () => store.proposals().pipe(Effect.orDie),
      answer: Effect.fn(
        function* ({ params, payload }) {
          return yield* answerProposal(
            store,
            yield* store.proposal(params.id),
            payload,
          );
        },
        Effect.catchTag("StoreError", Effect.die),
      ),
    });
  }),
);

const SourcesHandlers = HttpApiBuilder.group(
  Api.Api,
  "sources",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    return handlers.handle("list", () =>
      store.sourceStates(null).pipe(Effect.orDie),
    );
  }),
);

/**
 * Entries for the wiki: sending one queues a `wiki` run to file it, which a
 * waiting run already covers.
 */
const WikiHandlers = HttpApiBuilder.group(
  Api.Api,
  "wiki",
  Effect.fn(function* (handlers) {
    const store = yield* Store;
    const qmd = yield* Qmd;

    return handlers.handleAll({
      entries: () => store.wikiEntries().pipe(Effect.orDie),
      pages: () => store.wikiPages().pipe(Effect.orDie),
      search: Effect.fn(function* ({ query }) {
        if (query.meaning !== "true")
          return yield* store.searchWiki(query.q).pipe(Effect.orDie);

        const hits = yield* qmd.search(query.q);

        // The title and kind are the index's, as QMD only knows the files and
        // titles a hit by the heading nearest its match, such as "Summary"
        const pages = new Map(
          (yield* store.wikiPages().pipe(Effect.orDie)).map((page) => [
            page.path,
            page,
          ]),
        );

        return hits.map((hit): Domain.WikiHit => {
          const page = pages.get(hit.path);

          return {
            ...hit,
            title: page?.title ?? hit.title,
            kind: page?.kind ?? null,
          };
        });
      }),
      add: Effect.fn(function* ({ payload }) {
        const entry = yield* store.addWikiEntry(payload);

        yield* store.queueRun({
          job: Catalogue.wiki.id,
          trigger: "manual",
          release: null,
          command: null,
        });

        return entry;
      }, Effect.orDie),
      addMany: Effect.fn(function* ({ payload }) {
        const entries = yield* store.addWikiEntries(payload, null);

        yield* store.queueRun({
          job: Catalogue.wiki.id,
          trigger: "manual",
          release: null,
          command: null,
        });

        return entries;
      }, Effect.orDie),
    });
  }),
);

const LinksHandlers = HttpApiBuilder.group(Api.Api, "links", (handlers) =>
  Effect.succeed(handlers.handle("framing", ({ query }) => framing(query.url))),
).pipe(Layer.provide(FetchHttpClient.layer));

const ThemeHandlers = HttpApiBuilder.group(
  Api.Api,
  "theme",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    return handlers.handle("get", () => store.theme().pipe(Effect.orDie));
  }),
);

const SettingsHandlers = HttpApiBuilder.group(
  Api.Api,
  "settings",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    return handlers
      .handle("get", () => store.chatSettings().pipe(Effect.orDie))
      .handle("put", ({ payload }) =>
        store.putChatSettings(payload).pipe(Effect.orDie),
      )
      .handle("notifications", ({ params }) =>
        store.notificationSettingsOf(params.client).pipe(Effect.orDie),
      )
      .handle("putNotifications", ({ params, payload }) =>
        store
          .putNotificationSettings(params.client, payload)
          .pipe(Effect.orDie),
      );
  }),
);

const TokensHandlers = HttpApiBuilder.group(
  Api.Api,
  "tokens",
  Effect.fn(function* (handlers) {
    const tokens = yield* Tokens;

    return handlers.handleAll({
      list: ({ params }) => tokens.list(params.scope).pipe(Effect.orDie),
      add: ({ params, payload }) =>
        tokens.issue(params.scope, payload.name).pipe(
          Effect.map((token) => ({ token: Redacted.value(token) })),
          Effect.catchTag("StoreError", Effect.die),
        ),
      remove: ({ params }) =>
        tokens
          .revoke(params.scope, params.name)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
    });
  }),
);

/** A backup as a file to save, under its own name. */
const asFile = (download: Backups.Download) =>
  HttpApiSchema.withHeaders({
    // Headers are already sent by the time anything fails, so a failure
    // ends the download early and is only logged
    body: download.data.pipe(
      Stream.tapError((error) =>
        Effect.logWarning(
          `The download of ${download.name} stopped: ${error.message}`,
        ),
      ),
    ),
    headers: {
      "content-disposition": `attachment; filename="${download.name}"`,
    },
  });

const BackupsHandlers = HttpApiBuilder.group(
  Api.Api,
  "backups",
  Effect.fn(function* (handlers) {
    const backups = yield* Backups.Backups;

    return handlers.handleAll({
      list: () => backups.list,
      create: () => backups.create,
      file: ({ params }) => backups.file(params.name).pipe(Effect.map(asFile)),
      link: ({ params }) =>
        backups
          .link(params.name)
          .pipe(
            Effect.map((code) => ({ path: `api/backups/download/${code}` })),
          ),
      remove: ({ params }) => backups.remove(params.name),
      restore: ({ params }) => backups.restore(params.name),
      upload: ({ payload }) => backups.upload(payload),
    });
  }),
);

const BackupDownloadsHandlers = HttpApiBuilder.group(
  Api.Api,
  "backupDownloads",
  Effect.fn(function* (handlers) {
    const backups = yield* Backups.Backups;

    return handlers.handle("download", ({ params }) =>
      backups.download(params.code).pipe(Effect.map(asFile)),
    );
  }),
);

const SystemHandlers = HttpApiBuilder.group(
  Api.Api,
  "system",
  Effect.fn(function* (handlers) {
    // The routes are built as the server starts, so this is when it went live
    const since = yield* Clock.currentTimeMillis;

    return handlers
      .handle("health", () => HttpMiddleware.withLoggerDisabled(Effect.void))
      .handle("version", () => Effect.succeed({ version, since }));
  }),
);

const PairingHandlers = HttpApiBuilder.group(
  Api.Api,
  "pairing",
  Effect.fn(function* (handlers) {
    const pairing = yield* Pairing;

    return handlers.handle("code", () =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        return yield* pairing.code(originOf(request));
      }),
    );
  }),
);

const PairingRedeemHandlers = HttpApiBuilder.group(
  Api.Api,
  "pairingRedeem",
  Effect.fn(function* (handlers) {
    const pairing = yield* Pairing;

    return handlers.handle("redeem", ({ payload }) => pairing.redeem(payload));
  }),
);

/** The API's routes with `adminAuthorization`, needing a `Store`, `Tokens`, `Backups`, `Chat`, `Inbox` and `Pairing`. */
const apiRoutes = (
  adminAuthorization: Layer.Layer<Api.AdminAuthorization, never, Tokens>,
) =>
  HttpApiBuilder.layer(Api.Api, {
    openapiPath: "/api/openapi.json",
  }).pipe(
    Layer.provide([
      JobsHandlers,
      RunsHandlers,
      ActivityHandlers,
      TimelineHandlers,
      StatusHandlers,
      AttentionHandlers,
      CatchUpHandlers,
      ReportsHandlers,
      WorkHandlers,
      ReposHandlers,
      SkillsHandlers,
      ReleasesHandlers,
      ShepherdHandlers,
      NotesHandlers,
      TasksHandlers,
      ChatHandlers,
      MachinesHandlers,
      IssuesHandlers,
      InboxHandlers,
      WikiHandlers,
      ProposalsHandlers,
      SourcesHandlers,
      LinksHandlers,
      ThemeHandlers,
      SettingsHandlers,
      TokensHandlers,
      PairingHandlers,
      PairingRedeemHandlers,
      BackupsHandlers,
      BackupDownloadsHandlers,
      SystemHandlers,
    ]),
    Layer.provide([adminAuthorization, WorkerAuthorizationLayer]),
    // One for the handlers and the worker check alike
    Layer.provide(Addresses.layer),
  );

/** The API's routes, needing a `Store` and `Tokens`. */
/**
 * Where a worker opens its channel, upgrading to a WebSocket, so the server
 * can reach the OpenCode beside it. The worker's token is checked here as the
 * API's worker endpoints check it.
 */
const channelRoute = HttpRouter.add(
  "GET",
  Channel.channelPath,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const tokens = yield* Tokens;
    const opencodes = yield* OpenCodes;
    const store = yield* Store;
    const moves = yield* Moves;
    const jobSessions = yield* JobSessions;
    const authorization = request.headers["authorization"] ?? "";

    const worker = yield* tokens
      .authenticate(
        "worker",
        Redacted.make(authorization.replace(/^Bearer\s+/i, "")),
      )
      .pipe(Effect.orDie);

    if (Option.isNone(worker)) return HttpServerResponse.empty({ status: 401 });

    const socket = yield* request.upgrade;

    // Once its worker is connected, what a restart left on the machine goes
    const sweepIfOnline = opencodes.online.pipe(
      Effect.flatMap((online) =>
        online.includes(worker.value)
          ? Effect.forkDetach(jobSessions.sweep(worker.value))
          : Effect.void,
      ),
      Effect.asVoid,
    );

    // The channel outlives this request, which has handed the connection over
    yield* Effect.forkDetach(
      opencodes.attach(
        worker.value,
        socket,
        // A move waiting for this machine, or for its originals' machine,
        // carries on once it's back
        store
          .announce({ topic: "workers" })
          .pipe(Effect.andThen(moves.reconcile), Effect.andThen(sweepIfOnline)),
      ),
    );

    return HttpServerResponse.empty();
  }),
);

const unauthorized = HttpServerResponse.empty({ status: 401 });
const badRequest = HttpServerResponse.empty({ status: 400 });
const noContent = HttpServerResponse.empty({ status: 204 });

/** Authenticate an admin bearer token from an HTTP request. */
const authenticateBearerAdmin = (
  request: HttpServerRequest.HttpServerRequest,
) =>
  Effect.gen(function* () {
    const tokens = yield* Tokens;

    const match = /^Bearer\s+(\S+)$/i.exec(
      request.headers["authorization"] ?? "",
    );

    const raw = match?.[1];

    if (raw === undefined) return Option.none<string>();

    return yield* tokens
      .authenticate("admin", Redacted.make(raw))
      .pipe(Effect.orDie);
  });

const authenticateIngressAdmin = () =>
  Effect.succeed(Option.some("home-assistant"));

/**
 * Groundwork's `/push/*` contract routes, admin-authenticated on both the
 * main port and Home Assistant ingress.
 */
const pushHttpRoutes = (
  authenticateAdmin: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<Option.Option<string>, never, Tokens>,
) =>
  Layer.mergeAll(
    HttpRouter.add("GET", `/${groundworkPushRoutes.vapidKey}`, (request) =>
      Effect.gen(function* () {
        const admin = yield* authenticateAdmin(request);

        if (Option.isNone(admin)) return unauthorized;

        const push = yield* Push;

        return HttpServerResponse.jsonUnsafe({ publicKey: push.publicKey });
      }),
    ),
    HttpRouter.add(
      "POST",
      `/${groundworkPushRoutes.subscriptions}`,
      (request) =>
        Effect.gen(function* () {
          const admin = yield* authenticateAdmin(request);

          if (Option.isNone(admin)) return unauthorized;

          const body = yield* request.text.pipe(Effect.orElseSucceed(() => ""));

          const subscription = decodePushSubscription(body);

          if (subscription === undefined) return badRequest;

          const push = yield* Push;

          yield* push.subscribe(subscription, admin.value);

          return noContent;
        }),
    ),
    HttpRouter.add(
      "DELETE",
      `/${groundworkPushRoutes.subscriptions}`,
      (request) =>
        Effect.gen(function* () {
          const admin = yield* authenticateAdmin(request);

          if (Option.isNone(admin)) return unauthorized;

          const body = yield* request.text.pipe(Effect.orElseSucceed(() => ""));

          const unsubscribe = decodePushUnsubscribe(body);

          if (unsubscribe === undefined) return badRequest;

          const push = yield* Push;

          yield* push.unsubscribe(unsubscribe.endpoint);

          return noContent;
        }),
    ),
  );

export const routes = Layer.mergeAll(
  apiRoutes(AdminAuthorizationLayer),
  pushHttpRoutes(authenticateBearerAdmin),
  channelRoute,
);

/**
 * Admin access for Home Assistant ingress, where Home Assistant has already
 * signed the user in. Only safe behind `ingressGuard`.
 */
const IngressAdminAuthorizationLayer = Layer.succeed(
  Api.AdminAuthorization,
  Api.AdminAuthorization.of({
    bearer: (httpEffect) =>
      Effect.provideService(httpEffect, Api.CurrentAdmin, {
        name: "home-assistant",
      }),
  }),
);

/**
 * Refuses an API call from a dashboard of another version than the server's
 * with a 426, so the page moves itself onto the new release. Callers that
 * don't say a version, such as the CLI, workers and the page's event stream,
 * are let through, as are the paths a page learns the version from.
 */
const versionGuard = guardVersion({
  app: "upkeep",
  version,
  anyVersion: ["/api/health", "/api/version", "/api/pairing/redeem"],
  guards: (path) => path.startsWith("/api/"),
});

/**
 * Leaves successful responses out of the log, since workers and dashboards
 * poll the API all day and logging every answer pushed everything else out of
 * the journal. Failures and error statuses are still logged.
 */
const quietSuccess = <E, R>(
  httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Effect.tap(httpEffect, (response) =>
    response.status < 400
      ? HttpMiddleware.withLoggerDisabled(Effect.void)
      : Effect.void,
  );

/** Answers only the Supervisor on the ingress port, refusing everyone else. */
const ingressGuard =
  (supervisor: string) =>
  <E, R>(
    httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
      Option.exists(
        request.remoteAddress,
        (remote) => remote === supervisor || remote === `::ffff:${supervisor}`,
      )
        ? httpEffect
        : Effect.succeed(HttpServerResponse.empty({ status: 403 })),
    );

const contentTypes = new Map([
  ["html", "text/html; charset=utf-8"],
  ["js", "text/javascript; charset=utf-8"],
  ["css", "text/css; charset=utf-8"],
  ["svg", "image/svg+xml"],
]);

const { "index.html": indexHtml = "", ...bundled } = bundleDashboard();

/**
 * The PWA's files, as responses. The worker must be fetched fresh for a new
 * release to be noticed, and the icons and manifest carry no hash, so none of
 * them are cached for long. The icons come base64 encoded.
 */
const pwaFiles = new Map(
  Object.entries(bundled)
    .filter(([name]) => isPwaFile(name))
    .map(([name, body]) => [
      name,
      fileResponse(
        name,
        name.endsWith(".png") ? Buffer.from(body, "base64") : body,
      ),
    ]),
);

const assets = Object.fromEntries(
  Object.entries(bundled).filter(([name]) => !isPwaFile(name)),
);

/** Assets at least this big are also kept gzipped, for browsers that take it. */
const compressFrom = 1024;

const assetHeaders = {
  "cache-control": "public, max-age=31536000, immutable",
  vary: "accept-encoding",
};

/**
 * The dashboard's assets, built into the binary. Their names carry a content
 * hash, so they never change. The bigger ones are compressed once here, so
 * the page's script isn't sent whole on every load.
 */
const dashboardFiles = new Map(
  Object.entries(assets).map(([name, body]) => {
    const contentType = contentTypes.get(name.split(".").pop() ?? "");

    const plain = HttpServerResponse.text(body, {
      contentType,
      headers: assetHeaders,
    });

    return [
      name,
      {
        plain,
        gzipped:
          body.length < compressFrom
            ? plain
            : HttpServerResponse.uint8Array(
                Bun.gzipSync(new TextEncoder().encode(body)),
                {
                  contentType,
                  headers: { ...assetHeaders, "content-encoding": "gzip" },
                },
              ),
      },
    ];
  }),
);

const acceptsGzip = (request: HttpServerRequest.HttpServerRequest) =>
  /(?:^|,)\s*gzip\s*(?:;|,|$)/.test(request.headers["accept-encoding"] ?? "");

const notFound = HttpServerResponse.empty({ status: 404 });

/** The page, with its base set to `base` so links and assets resolve under it. */
const page = (base: string) =>
  HttpServerResponse.text(
    indexHtml.replace('<base href="/"', `<base href="${base}"`),
    {
      contentType: contentTypes.get("html"),
      headers: { "cache-control": "no-cache" },
    },
  );

const rootPage = page("/");

/** Home Assistant's ingress prefix, such as `/api/hassio_ingress/<token>`. */
const ingressPath = /^\/api\/hassio_ingress\/[\w-]+$/;

/**
 * The dashboard. Asset files are served as they are, and every other path
 * outside the API gets the page, which routes in the browser. Under ingress
 * the page's base is the path Home Assistant serves it from.
 */
const dashboard = (options: { readonly ingress: boolean }) =>
  HttpRouter.add("GET", "/*", (request) => {
    const path = new URL(request.url, "http://upkeep").pathname.slice(1);
    const file = dashboardFiles.get(path);
    const pwaFile = pwaFiles.get(path);

    if (pwaFile !== undefined) return Effect.succeed(pwaFile);

    if (file !== undefined) {
      return Effect.succeed(acceptsGzip(request) ? file.gzipped : file.plain);
    }

    // A missing file is a 404, but only where files are: at the top, where
    // the build puts its scripts and styles, and under icons/. A page's path
    // can have a dot in it, such as a repository named like a domain
    const looksLikeFile =
      path.includes(".") &&
      path !== "index.html" &&
      (!path.includes("/") || path.startsWith("icons/"));

    if (
      path === "api" ||
      path.startsWith("api/") ||
      path === "push" ||
      path.startsWith("push/") ||
      looksLikeFile
    ) {
      return Effect.succeed(notFound);
    }

    const prefix = request.headers["x-ingress-path"];

    return Effect.succeed(
      options.ingress && prefix !== undefined && ingressPath.test(prefix)
        ? page(`${prefix}/`)
        : rootPage,
    );
  });

/**
 * Queue each scheduled job on its cron. A failure is logged and the schedule
 * carries on; a run that's still waiting isn't queued twice. On start, a job
 * whose last tick passed while the server was down, with no scheduled run
 * since, is queued once rather than waiting for its next tick.
 */
export const scheduler = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Store;
    const now = yield* Clock.currentTimeMillis;

    const last = yield* store
      .lastScheduled()
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logError(cause).pipe(Effect.as(new Map<string, number>())),
        ),
      );

    for (const job of Catalogue.jobs) {
      if (job.schedule === null || job.machine === true) continue;

      const queued = last.get(job.id);
      const tick = Cron.prev(Cron.parseUnsafe(job.schedule), now).getTime();

      const scheduled = queue({
        job: job.id,
        trigger: "schedule",
        release: null,
      }).pipe(
        Effect.provideService(Store, store),
        Effect.catchCause(Effect.logError),
      );

      if (queued !== undefined && queued < tick)
        yield* Effect.logInfo(
          `Catching up ${job.id}, whose last tick passed while the server was down`,
        ).pipe(Effect.andThen(scheduled));

      yield* scheduled.pipe(
        Effect.schedule(Schedule.cron(job.schedule)),
        Effect.forkScoped,
      );
    }
  }),
);

/**
 * Queue each machine job on each live worker that runs it, whose latest run
 * of it is older than the job's last scheduled time on that worker: its own
 * cron for the stage when it gives one, or the job's. A cron of the worker's
 * that won't parse counts as the job's.
 */
export const queueMachineRuns = Effect.fn("queueMachineRuns")(function* (
  cronOf: (expression: string) => Cron.Cron | null,
) {
  const store = yield* Store;
  const now = yield* Clock.currentTimeMillis;
  const workers = yield* liveWorkers();

  const jobs = Catalogue.machineJobs.flatMap((job) =>
    job.schedule === null ? [] : [{ job, schedule: job.schedule }],
  );

  const latest = yield* store.machineRuns(jobs.map(({ job }) => job.id));

  for (const { job, schedule } of jobs) {
    const runs = latest.get(job.id) ?? [];

    for (const { worker, machine } of workers) {
      if (!Catalogue.runsOn(job, machine)) continue;

      const own =
        job.stage === undefined ? undefined : machine?.schedules?.[job.stage];

      const cron = (own === undefined ? null : cronOf(own)) ?? cronOf(schedule);

      if (cron === null) continue;

      const due = Cron.prev(cron, now).getTime();

      const last = runs.find(
        (run) =>
          run.command?.kind === "machine" && run.command.worker === worker,
      );

      if (last !== undefined && last.queuedAt >= due) continue;

      yield* queue({
        job: job.id,
        trigger: "schedule",
        release: null,
        command: { kind: "machine", worker },
      });
    }
  }
});

/** Parse each cron expression once, keeping null for one that won't parse. */
export const cronCache = () => {
  const parsed = new Map<string, Cron.Cron | null>();

  return (expression: string) => {
    const known = parsed.get(expression);

    if (known !== undefined) return known;

    const cron = Result.getOrNull(Cron.parse(expression));

    parsed.set(expression, cron);

    return cron;
  };
};

/**
 * Queue the machine jobs that are due, once a minute. That keeps the schedule
 * and catches a worker up when it comes back after being off.
 */
export const machineScheduler = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Store;
    const cronOf = cronCache();

    yield* queueMachineRuns(cronOf).pipe(
      Effect.provideService(Store, store),
      Effect.catchCause(Effect.logError),
      Effect.repeat(Schedule.spaced("1 minute")),
      Effect.forkScoped,
    );
  }),
);

/**
 * Queue each enabled report whose cron schedule is due and hasn't had a run
 * queued since its last scheduled tick.
 */
export const queueReportRuns = Effect.fn("queueReportRuns")(function* (
  cronOf: (expression: string) => Cron.Cron | null,
) {
  const store = yield* Store;
  const now = yield* Clock.currentTimeMillis;

  const [definitions, latest] = yield* Effect.all([
    store.reports.definitions(),
    store.reports.latestRunAt(),
  ]);

  for (const report of definitions) {
    if (!report.enabled || report.schedule === null) continue;

    const cron = cronOf(report.schedule);

    if (cron === null) continue;

    const due = Cron.prev(cron, now).getTime();
    const last = latest.get(report.id);

    if (last !== undefined && last >= due) continue;

    yield* queue({
      job: Catalogue.report.id,
      trigger: "schedule",
      release: null,
      command: { kind: "report", reportId: report.id },
    });
  }
});

/** Queue scheduled reports that are due, once a minute. */
export const reportScheduler = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Store;
    const cronOf = cronCache();

    yield* queueReportRuns(cronOf).pipe(
      Effect.provideService(Store, store),
      Effect.catchCause(Effect.logError),
      Effect.repeat(Schedule.spaced("1 minute")),
      Effect.forkScoped,
    );
  }),
);

/**
 * Requeue runs whose worker stopped sending heartbeats, or fail them when
 * it's happened to them before, once a minute.
 */
export const lostRuns = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Store;
    const triage = yield* Triage;

    yield* Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const lost = yield* store.failLost(now - Duration.toMillis(lostAfter));

      for (const run of lost.requeued) {
        yield* Effect.logWarning(`Requeued ${run.job}, lost once`).pipe(
          Effect.annotateLogs({ run: run.id }),
        );
      }

      for (const run of lost.failed) {
        yield* Effect.logWarning(`Lost ${run.job} on ${run.worker}`).pipe(
          Effect.annotateLogs({ run: run.id }),
        );

        yield* healEnded(run, []).pipe(Effect.catchCause(Effect.logError));
        yield* followMachine(run).pipe(Effect.catchCause(Effect.logError));
      }
    }).pipe(
      Effect.provideService(Store, store),
      Effect.provideService(Triage, triage),
      Effect.catchCause(Effect.logError),
      Effect.repeat(Schedule.spaced(Duration.minutes(1))),
      Effect.forkScoped,
    );
  }),
);

/**
 * Once at start, settle what's left of jobs a release removed or renamed,
 * which no worker runs and nothing later settles.
 */
export const settleRemovedJobs = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Store;
    const jobs = yield* store.settleRemovedJobs();

    if (jobs.length > 0)
      yield* Effect.logInfo(
        `Settled the runs of jobs no longer in the catalogue: ${jobs.join(", ")}`,
      );
  }).pipe(Effect.catchCause(Effect.logError)),
);

/** How long finished runs are kept, and how many of each job's survive that. */
const retention = Config.all({
  days: Config.Int("UPKEEP_KEEP_DAYS").pipe(Config.withDefault(30)),
  runs: Config.Int("UPKEEP_KEEP_RUNS").pipe(Config.withDefault(20)),
});

/** How often the server pulls GitHub's events from the queue. */
const eventsEvery = Duration.seconds(5);

/** Say what a new GitHub event is about, for the server's log. */
const eventLine = (event: Domain.GitHubEvent) =>
  [
    `${event.event}${event.action === null ? "" : ` ${event.action}`} on ${event.repo}`,
    event.ref,
    event.release?.tag,
    event.workflow === null
      ? undefined
      : `${event.workflow.name} ${event.workflow.conclusion ?? "running"}`,
  ]
    .filter((part) => part !== null && part !== undefined)
    .join(" ");

/**
 * Act on a new GitHub event. A release being published, or a pre-release
 * promoted (`released`), goes through the same path as the releases job's
 * report, so the scheduled run seeing it later queues nothing. A push or a
 * finished workflow run queues the runs `EventJobs.runsFor` asks for, on a
 * tracked repository only: one narrowed to the repository needs it tracked
 * for the job (or at all, for watch). A waiting run is reused, so a burst of
 * pushes queues one. A machine job, such as the first-party upgrade after a
 * package publish, is queued on every live worker. Returns the runs queued.
 */
const handleEvent = Effect.fn("handleEvent")(function* (
  event: Domain.GitHubEvent,
) {
  if (event.event === "release") {
    if (
      event.action !== "released" ||
      event.release === null ||
      event.release.tag === ""
    )
      return [];

    return yield* queueReleases(
      [{ repo: event.repo, tag: event.release.tag, url: event.release.url }],
      "event",
    );
  }

  const store = yield* Store;

  // A pull request, review or check only matters on Shepherd's pull requests,
  // which the next pass reads in full, queued now rather than on the schedule
  if (event.pullRequest !== undefined && event.pullRequest !== null) {
    const touched = yield* store.shepherd.onEvent(event);

    if (touched.stale === 0) return [];

    const run = yield* queue({
      job: Catalogue.shepherd.id,
      trigger: "event",
      release: null,
      repo: null,
    });

    return Option.toArray(run);
  }

  const tracked = (yield* store.repos()).find(
    (repo) => repo.repo.toLowerCase() === event.repo.toLowerCase(),
  );

  const queued: Array<Domain.Run> = [];

  for (const { job: id, repo } of EventJobs.runsFor(event)) {
    const job = Option.getOrNull(findJob(id));

    if (job === null) continue;

    // A machine job runs on every live worker that runs it, as on its schedule
    if (job.machine === true) {
      const run = yield* queueMachine(job, "event");

      if (Option.isSome(run)) queued.push(run.value);

      continue;
    }

    // A narrowed run only goes to a job the repository is tracked for; a run
    // of the whole job, such as sync on a groundwork push, needs neither
    const needs = Catalogue.trackingJob(job);

    if (
      repo !== null &&
      (tracked === undefined ||
        !Catalogue.scopable(job) ||
        (needs !== null && !tracked.jobs.includes(needs)))
    )
      continue;

    const run = yield* queue({
      job: job.id,
      trigger: "event",
      release: null,
      repo: repo === null ? null : (tracked?.repo ?? null),
    });

    if (Option.isSome(run)) queued.push(run.value);
  }

  return queued;
});

/**
 * Pull GitHub's events from the queue every few seconds, record each delivery
 * by its ID so a repeat is dropped, act on it, then ack the batch. A batch
 * that can't be recorded or acted on isn't acked, so it comes back after its
 * visibility timeout, and a delivery that failed is forgotten so it's acted
 * on then. A message that doesn't decode is acked and logged, since it never
 * will.
 */
export const pullEvents = Layer.effectDiscard(
  Effect.gen(function* () {
    const events = yield* Events;
    const store = yield* Store;

    if (!events.enabled) return;

    yield* Effect.gen(function* () {
      const pulled = yield* events.pull();

      for (const message of pulled) {
        if (Option.isNone(message.event)) {
          yield* Effect.logWarning("Dropped an event that didn't decode");
          continue;
        }

        const event = message.event.value;

        if (!(yield* store.recordEvent(event))) continue;

        const queued = yield* handleEvent(event).pipe(
          Effect.provideService(Store, store),
          Effect.onError(() =>
            store.forgetEvent(event.delivery).pipe(Effect.ignore),
          ),
        );

        yield* Effect.logInfo(
          `GitHub event: ${eventLine(event)}${queued.length === 0 ? "" : `, queued ${queued.map((run) => run.job).join(", ")}`}`,
        ).pipe(Effect.annotateLogs({ delivery: event.delivery }));
      }

      yield* events.ack(pulled.map((message) => message.lease));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Couldn't pull GitHub events", cause),
      ),
      Effect.repeat(Schedule.spaced(eventsEvery)),
      Effect.forkScoped,
    );
  }),
);

/** How long a read or dismissed inbox entry is kept after its last change. */
const entryDays = 30;

/**
 * Once an hour, delete finished runs and their logs past the retention
 * window, keeping the latest runs of each job however old they are, then old
 * inbox entries that were read or dismissed, and GitHub events and regression
 * decisions past the window.
 */
export const pruneRuns = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Store;
    const keep = yield* retention;

    yield* Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      const pruned = yield* store.prune(
        now - Duration.toMillis(Duration.days(keep.days)),
        keep.runs,
      );

      if (pruned > 0) yield* Effect.logInfo(`Pruned ${pruned} old runs`);

      const entries = yield* store.pruneInbox(
        now - Duration.toMillis(Duration.days(entryDays)),
      );

      if (entries > 0) {
        yield* Effect.logInfo(`Pruned ${entries} old inbox entries`);
      }

      const events = yield* store.pruneEvents(
        now - Duration.toMillis(Duration.days(keep.days)),
      );

      if (events > 0)
        yield* Effect.logInfo(`Pruned ${events} old GitHub events`);

      const decisions = yield* store.pruneRegressionDecisions(
        now - Duration.toMillis(Duration.days(keep.days)),
      );

      if (decisions > 0)
        yield* Effect.logInfo(`Pruned ${decisions} old regression decisions`);

      const timeline = yield* store.pruneTimeline(
        now - Duration.toMillis(Duration.days(Api.timelineDays)),
      );

      if (timeline > 0)
        yield* Effect.logInfo(`Pruned ${timeline} old Activity items`);
    }).pipe(
      Effect.catchCause(Effect.logError),
      Effect.repeat(Schedule.spaced(Duration.hours(1))),
      Effect.forkScoped,
    );
  }),
);

export interface ServeOptions {
  readonly hostname: string;
  readonly port: number;
  /**
   * A second port for Home Assistant ingress, which only answers `ingressFrom`
   * and treats every request as an admin's, since Home Assistant has already
   * signed the user in.
   */
  readonly ingressPort: Option.Option<number>;
  /** The address ingress requests come from: the Supervisor's. */
  readonly ingressFrom: string;
  /** The server's public URL for phone pairing links. */
  readonly publicUrl?: Option.Option<string>;
}

/**
 * How long stopping waits for requests in flight. A worker's claim is nearly
 * always held open, and Bun's default of 20 seconds outlasts the 10 the
 * Supervisor gives an app to stop before it kills it. A held claim that's cut
 * off is retried by its worker.
 */
const gracefulShutdownTimeout = Duration.seconds(3);

/**
 * The largest request the server takes: a backup's upload can be as big as
 * the store, more than Bun's default of 128 MB.
 */
const maxRequestBodySize = 2 ** 40;

/**
 * Serve the API and the dashboard over plain HTTP, with the scheduler and the
 * lost-run, unpark, waiting heal and prune sweeps. For HTTPS, put it behind a
 * reverse proxy, which handles TLS. A restore needs a `Restart`, which `run`
 * gives it.
 */
export const layer = (options: ServeOptions) =>
  Layer.mergeAll(
    HttpRouter.serve(Layer.merge(routes, dashboard({ ingress: false })), {
      middleware: (effect) => quietSuccess(versionGuard(effect)),
    }).pipe(
      Layer.provide(
        BunHttpServer.layer({
          hostname: options.hostname,
          port: options.port,
          gracefulShutdownTimeout,
          maxRequestBodySize,
        }),
      ),
    ),
    Option.match(options.ingressPort, {
      onNone: () => Layer.empty,
      onSome: (port) =>
        HttpRouter.serve(
          Layer.mergeAll(
            apiRoutes(IngressAdminAuthorizationLayer),
            pushHttpRoutes(authenticateIngressAdmin),
            dashboard({ ingress: true }),
          ),
          {
            middleware: (effect) =>
              quietSuccess(
                ingressGuard(options.ingressFrom)(versionGuard(effect)),
              ),
          },
        ).pipe(
          Layer.provide(
            BunHttpServer.layer({
              hostname: options.hostname,
              port,
              gracefulShutdownTimeout,
              maxRequestBodySize,
            }),
          ),
        ),
    }),
    scheduler,
    machineScheduler,
    reportScheduler,
    lostRuns,
    settleRemovedJobs,
    unparkResolved,
    retryParked,
    healWaiting,
    retryGitHubDown,
    pruneRuns,
    pullEvents,
    jobSessionSweeper,
    PushNotifier.layer(status().pipe(Effect.orDie)),
  ).pipe(
    Layer.provide(Issues.layer),
    Layer.provide(Pairing.layer(options.publicUrl ?? Option.none())),
    Layer.provide([
      Tokens.layer,
      Push.layer,
      Triage.layer,
      Qmd.layer,
      Events.layer,
      GitHubApp.layer,
      Bot.layer,
      JobSessions.layer.pipe(
        Layer.provideMerge(Chats.layer),
        Layer.provideMerge(Chat.layer),
      ),
      Inbox.layer,
      Backups.Backups.layer,
      Moves.layer,
    ]),
    Layer.provideMerge(OpenCodes.layer),
    Layer.provideMerge(Store.layer),
  );

/**
 * Run the server until it's stopped, putting a staged restore in place
 * before each start. Asked to restart, such as by a restore, it stops
 * everything and starts again in this process.
 */
export const run = (options: ServeOptions) =>
  Effect.gen(function* () {
    while (true) {
      yield* Backups.applyPending;

      const restarting = yield* Deferred.make<void>();

      const restart = Layer.succeed(
        Restart,
        Restart.of({
          request: Deferred.succeed(restarting, undefined).pipe(Effect.asVoid),
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(layer(options).pipe(Layer.provide(restart)));
          yield* Deferred.await(restarting);
          // So the request that asked gets its answer first
          yield* Effect.sleep(Duration.seconds(1));
          yield* Effect.logInfo("Restarting the server");
        }),
      );
    }
  });
