/**
 * The worker: it takes runs of the jobs it knows from the server, runs each
 * one while sending heartbeats and its log, and reports how it ended. Jobs
 * run in lanes, one run per lane at a time, so a long heal doesn't hold up
 * the schedule. Nothing a run or the server does stops a lane, so a worker
 * keeps going through a failed job or a server restart. No lane but the
 * machine lane, which only needs git, takes new work while the machine
 * login's GitHub rate limit is down to its reserve, and a run that fails
 * while a limit is spent runs again once it resets, with no new work taken
 * until then. A run that fails while a part of GitHub it uses is down waits
 * for it and runs again, and no lane but the machine lane takes new work
 * while the REST API is down. Asked to drain, such as after an upgrade, it
 * finishes the runs it has and stops, rather than cutting them off, unless
 * they take longer than the drain's limit. It drains at most once in its
 * first 15 minutes up, so upgrades close together restart it once, and its
 * quick and checks lanes keep going while a longer run holds the drain.
 */
import type { GitHub } from "@timmo001/effect-gh";
import type { Gh } from "@timmo001/effect-gh/cli";
import { Api, Catalogue, Client, Domain } from "@upkeep/api";
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Option,
  Predicate,
  Record,
  Ref,
  Schedule,
  Schema,
  Stream,
} from "effect";
import type { FileSystem, Path } from "effect";
import { HttpClientError, type HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import type { Lookups } from "./deps/Datasources";
import * as AssistReviews from "./AssistReviews";
import * as Drain from "./Drain";
import * as ProposalQuestions from "./ProposalQuestions";
import * as ShepherdReports from "./ShepherdReports";
import { logResolved, which } from "./Environment";
import { pretty, reason } from "./Failure";
import * as GitHubApp from "./GitHubApp";
import * as InboxAddress from "./InboxAddress";
import * as InboxReplies from "./InboxReplies";
import * as Lane from "./Lane";
import * as Notify from "./Notify";
import * as Outages from "./Outages";
import * as Prompts from "./Prompts";
import * as RateLimits from "./RateLimits";
import { narrowTo, Reporter } from "./Reporter";
import { RunLog } from "./RunLog";
import * as Schedules from "./Schedules";
import * as Settings from "./settings";
import * as Status from "./Status";
import * as Theme from "./Theme";

/** What a handler ends with when its run found nothing to do. */
export const skipped = "skipped";

/**
 * What a handler ends with when it found work only an agent can do, such as
 * a drift review, with nothing failing: the server heals each repository as
 * it would a failed consumer, and the run ends `handed-off`.
 */
export const HandedOff = Schema.TaggedStruct("HandedOff", {
  repos: Schema.Array(Schema.String),
});

export interface HandedOff extends Schema.Schema.Type<typeof HandedOff> {}

/**
 * What a job does when it runs, given the release it's for and, for a command
 * run, what it's asked to do. It ends with `skipped` when it found nothing to
 * do, or `HandedOff` when it handed work to an agent.
 */
export type Handler = (
  release: Domain.Release | null,
  command: Domain.Command | null,
) => Effect.Effect<
  void | typeof skipped | HandedOff,
  unknown,
  | RunLog
  | Reporter
  | Gh
  | GitHub
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | Lookups
>;

/** The jobs a worker can run, by job ID. */
export type Handlers = Readonly<Record<Domain.JobId, Handler>>;

export interface WorkOptions {
  /** How long to wait before asking again when there's nothing to run. */
  readonly pollInterval?: Duration.Input;
  /**
   * The same for the command lane, shorter so what the dashboard asks for,
   * such as starting an agent, is picked up in seconds.
   */
  readonly commandPollInterval?: Duration.Input;
  /** How often to tell the server a run is still going. */
  readonly heartbeatInterval?: Duration.Input;
  /**
   * What to do when the server refuses this worker as older than itself,
   * such as updating the machine's packages, at most every 15 minutes: a
   * refused worker takes no runs, so no job can update it. It ends with
   * whether the worker should now drain and restart on what it installed.
   */
  readonly onOutdated?: Effect.Effect<
    boolean,
    never,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
  >;
  /**
   * Each ask for the worker to stop taking runs, such as its package's
   * upgrade sending SIGHUP: after the first, it finishes the runs it has, then
   * `work` returns so it can start again on the new binary. Later asks only
   * say when it drains.
   */
  readonly drain?: Stream.Stream<void>;
  /**
   * How long the worker has to have been up before a drain asked for starts,
   * 15 minutes by default. One asked for sooner waits until then, so a run of
   * upgrades, such as several pushes in a row, restarts it once rather than
   * stopping its work for each.
   */
  readonly drainAfter?: Duration.Input;
  /**
   * How long a drain waits for the runs in hand, 2 hours by default, so a
   * run that never ends doesn't hold up every other job. What's still going
   * then is interrupted, and the server puts it back at the front of the
   * queue.
   */
  readonly drainLimit?: Duration.Input;
}

/** The server stopped counting the run as this worker's, so it stops. */
export class RunLost extends Schema.TaggedError<RunLost>()("RunLost", {
  id: Schema.String,
}) {
  override get message() {
    return `The server no longer has run ${this.id} running here: it was cancelled or lost`;
  }
}

/** The worker's settings leave it no job to take, such as no machine stages. */
export class NoJobs extends Schema.TaggedError<NoJobs>()("NoJobs", {}) {
  override get message() {
    return "The settings leave this worker no jobs to take: list a machine stage or a job, or drop machine.only";
  }
}

/**
 * Some of a job's consumers failed. The server queues a heal for each one,
 * rather than one for Upkeep itself. Why each failed follows, as the job
 * logged it, so the run's error says what went wrong.
 */
export class ConsumersFailed extends Schema.TaggedError<ConsumersFailed>()(
  "ConsumersFailed",
  {
    action: Schema.String,
    repos: Schema.Array(Schema.String),
    reasons: Schema.optionalKey(Schema.Array(Schema.String)),
  },
) {
  override get message() {
    const reasons = this.reasons ?? [];

    return [
      `Couldn't ${this.action} ${this.repos.join(", ")}${reasons.length > 0 ? ":" : ""}`,
      ...reasons,
    ].join("\n");
  }
}

/** How a run ended, for the server. The cause of a failure is its error. */
const outcome = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) {
    if (Schema.is(HandedOff)(exit.value)) {
      return {
        outcome: "handed-off" as const,
        consumers: exit.value.repos,
      };
    }

    return {
      outcome:
        exit.value === skipped ? ("skipped" as const) : ("succeeded" as const),
    };
  }

  const error = Cause.findErrorOption(exit.cause);
  const failed = error.pipe(Option.filter(Schema.is(ConsumersFailed)));

  if (Option.isSome(Option.filter(error, Schema.is(Outages.GitHubDown))))
    return { outcome: "github-down" as const, error: reason(exit.cause) };

  const stopped = Cause.hasInterruptsOnly(exit.cause);

  return {
    outcome: "failed" as const,
    error: stopped
      ? "The worker stopped before the run finished"
      : pretty(exit.cause),
    // One that couldn't reach a server, such as Upkeep's restarting for an
    // upgrade, didn't fail in itself, so it's queued again once, as one the
    // worker stopped is, rather than failing a heal that nothing heals
    interrupted:
      stopped ||
      Option.exists(
        error,
        (failure) =>
          HttpClientError.isHttpClientError(failure) &&
          Predicate.isTagged(failure.reason, "TransportError"),
      ),
    ...Option.match(failed, {
      onNone: () => ({}),
      onSome: (error) => ({ consumers: error.repos }),
    }),
  };
};

/** How many times a run that failed on a spent rate limit runs again. */
const limitWaits = 2;

/** What's left of `interval` after `elapsed` milliseconds, or none. */
const remaining = (interval: Duration.Input, elapsed: number) =>
  Duration.millis(Math.max(Duration.toMillis(interval) - elapsed, 0));

/**
 * The lanes whose runs take seconds, which keep taking runs while a drain
 * waits on a longer one in another lane.
 */
const shortLanes: ReadonlySet<Domain.Lane> = new Set(["quick", "checks"]);

/** What the worker hears from its runs about GitHub outages. */
interface Outage {
  /** Wait on a part of GitHub, shown in the status while it's waited on. */
  readonly waiting: (
    part: Outages.Part,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** A run found the REST API down, so new runs wait for it. */
  readonly apiDown: Effect.Effect<void>;
}

/** Run one claimed run to the end and report how it went. */
const execute = Effect.fnUntraced(function* (
  handler: Handler,
  run: Domain.Run,
  heartbeatInterval: Duration.Input,
  hold: (until: number) => Effect.Effect<void>,
  outage: Outage,
  app: GitHubApp.Runs,
) {
  const client = yield* Client;
  const params = { id: run.id };
  const asApp = yield* app.forRun(run.job);

  // A run the server no longer has as ours, such as one it failed as lost or
  // one that was cancelled, stops here. The server holds each heartbeat until
  // the next is due, or ends it early when the run is cancelled. Anything
  // else, like the server being down for a moment, is only logged so the run
  // carries on.
  const beat = client.work
    .heartbeat({
      params,
      query: { wait: Duration.toSeconds(heartbeatInterval) },
    })
    .pipe(
      Effect.as(true),
      Effect.catchTag(["RunNotClaimed", "RunNotFound"], () =>
        Effect.succeed(false),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Couldn't send a heartbeat", error).pipe(
          Effect.as(true),
        ),
      ),
    );

  // An older server answers straight away, so the rest of the interval is
  // waited out here
  const heartbeats = Effect.gen(function* () {
    for (;;) {
      const started = yield* Clock.currentTimeMillis;

      if (!(yield* beat)) break;

      yield* Effect.sleep(
        remaining(
          heartbeatInterval,
          (yield* Clock.currentTimeMillis) - started,
        ),
      );
    }

    return yield* new RunLost({ id: run.id });
  });

  yield* Effect.logInfo(`Running ${run.job}`).pipe(
    Effect.annotateLogs({ run: run.id }),
  );

  // A run that failed while GitHub's rate limit was spent most likely failed
  // on it, so it runs again once the limit resets rather than failing and
  // using up a heal. Otherwise the parts of GitHub its job uses are checked:
  // one that doesn't answer is waited for, up to two hours from when it was
  // first found down, and the run goes again once it's back. One that stays
  // down ends the run as GitHub down, which no heal is for. A heal is left
  // alone: it waits for its agent itself, and mustn't start a second one.
  const attempt = (
    waited: number,
    downSince: number | null,
  ): Effect.Effect<
    Effect.Success<ReturnType<Handler>>,
    unknown,
    Effect.Services<ReturnType<Handler>>
  > =>
    handler(run.release, run.command).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (run.job === Catalogue.heal.id || Cause.hasInterruptsOnly(cause))
            return yield* Effect.failCause(cause);

          const reset =
            waited >= limitWaits
              ? Option.none<number>()
              : yield* RateLimits.spentUntil();

          if (Option.isSome(reset)) {
            yield* hold(reset.value);

            const delay = RateLimits.waitUntil(
              reset.value,
              yield* Clock.currentTimeMillis,
            );

            yield* RunLog.use((log) =>
              log.write(
                "warn",
                `Failed while GitHub's rate limit was spent, ${reason(cause)}. Running again after it resets at ${RateLimits.at(reset.value)}, in ${Duration.format(delay)}`,
              ),
            );
            yield* Effect.sleep(delay);

            return yield* attempt(waited + 1, downSince);
          }

          const found = yield* Outages.down(Outages.uses(run.job));

          if (Option.isNone(found)) return yield* Effect.failCause(cause);

          const part = found.value;
          const since = downSince ?? (yield* Clock.currentTimeMillis);
          const until = since + Duration.toMillis(Outages.maxWait);

          if (part === "rest") yield* outage.apiDown;

          const page = yield* Outages.statusPage(part);

          yield* RunLog.use((log) =>
            log.write(
              "warn",
              `Failed while GitHub's ${Outages.names[part]} wasn't answering, ${reason(cause)}. Running again once it's back, checking every ${Duration.format(Outages.checkEvery)}, for up to ${Duration.format(Outages.maxWait)}. ${page}`,
            ),
          );

          const back = yield* Outages.waitBack(part, until).pipe(
            outage.waiting(part),
          );

          if (!back)
            return yield* new Outages.GitHubDown({
              part,
              minutes: Math.round(
                ((yield* Clock.currentTimeMillis) - since) / 60_000,
              ),
              error: reason(cause),
            });

          yield* RunLog.use((log) =>
            log.write(
              "info",
              `GitHub's ${Outages.names[part]} is back, so running again`,
            ),
          );

          return yield* attempt(waited, since);
        }),
      ),
    );

  const scope = run.repo ?? null;

  // A job that runs as the App has its spawner and `gh` swapped for the run,
  // including the rate limit read and GitHub checks when it fails, which are
  // the App's then
  const attempts = attempt(0, null).pipe(Effect.provide(asApp));

  return yield* (
    scope === null
      ? attempts
      : RunLog.use((log) => log.write("info", `Only working on ${scope}`)).pipe(
          Effect.andThen(attempts),
        )
  ).pipe(
    Effect.raceFirst(heartbeats),
    Effect.provide([RunLog.remote(run.id), Reporter.remote(run.id, scope)]),
    Effect.onExit((exit) =>
      client.work.finish({ params, payload: outcome(exit) }).pipe(
        // A server restarting, such as for an upgrade, is back within a
        // minute, and a run whose end isn't reported is only requeued
        Effect.retry({
          while: (error) =>
            HttpClientError.isHttpClientError(error) &&
            Predicate.isTagged(error.reason, "TransportError"),
          schedule: Schedule.exponential("1 second"),
          times: 6,
        }),
        Effect.andThen(
          Effect.logInfo(`Finished ${run.job}: ${outcome(exit).outcome}`),
        ),
        Effect.catchTag("RunNotClaimed", () =>
          Effect.logInfo(`The server had already ended ${run.job}`),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Couldn't report how the run ended", cause),
        ),
        Effect.annotateLogs({ run: run.id }),
      ),
    ),
    Effect.exit,
    Effect.map(Exit.isFailure),
  );
});

/**
 * The jobs a worker with these handlers takes under these settings. One with
 * no catch-up settings leaves catch-up runs to another, as its empty areas
 * would replace the rules, one without assist settings leaves assist runs,
 * and one without wiki settings leaves wiki runs to the worker that keeps it.
 */
export const jobsFor = (
  handlers: Handlers,
  choice: Settings.JobChoice,
  settings: Settings.Settings,
) => {
  const sortsCatchUp = settings.catchUp !== undefined;
  const assists = settings.assist !== undefined;
  const keepsWiki = settings.wiki !== undefined;

  return Record.keys(handlers).filter(
    (id) =>
      (id !== Catalogue.catchUp.id || sortsCatchUp) &&
      (id !== Catalogue.assist.id || assists) &&
      ((id !== Catalogue.wiki.id && id !== Catalogue.wikiSurvey.id) ||
        keepsWiki) &&
      Settings.takes(
        choice,
        Catalogue.jobs.find((job) => job.id === id),
      ),
  );
};

/** Take and run jobs from the server until the worker is stopped. */
export const work = Effect.fn("Worker.work")(function* (
  handlers: Handlers,
  options: WorkOptions = {},
) {
  const client = yield* Client;
  // Read once, so the lanes and what the server is told stay as they started.
  // Settings that would choose other jobs later have it drain and restart.
  const choice = yield* Settings.loadJobChoice();

  const loaded = yield* Settings.load().pipe(
    Effect.orElseSucceed((): Settings.Settings => ({})),
  );

  const jobs = jobsFor(handlers, choice, loaded);

  const machine = Settings.machineReport(choice, jobs);

  if (jobs.length === 0) return yield* new NoJobs();

  const pollInterval = options.pollInterval ?? "30 seconds";
  const commandPollInterval = options.commandPollInterval ?? "3 seconds";
  const heartbeatInterval = options.heartbeatInterval ?? "1 minute";

  const status = yield* Status.make;
  yield* logResolved;
  const app = yield* GitHubApp.make;

  // Once asked to drain, each lane stops taking runs after the one it has,
  // and the worker ends when the runs it let go on beside the lanes are done
  const draining = yield* Deferred.make<void>();
  const beside = yield* FiberSet.make<void, never>();

  // The runs in hand outside the short lanes, which are what keep a draining
  // worker up. While one goes on, the short lanes have no reason to stop.
  const holding = yield* Ref.make(0);
  const upSince = yield* Clock.currentTimeMillis;

  const drainAfter = Duration.fromInputUnsafe(
    options.drainAfter ?? "15 minutes",
  );

  // An upgrade soon after the last one waits until the worker has been up a
  // while, so pushes in a row don't stop its work over and over. Each drain
  // holds every lane but the short ones until its longest run ends. The first
  // ask sets when; each later one says when, so it doesn't look ignored.
  const drainAt = yield* Ref.make<number | null>(null);

  const ask = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;
    const at = yield* Ref.get(drainAt);

    if (at !== null) return yield* Effect.logInfo(Drain.repeatNotice(at, now));

    const starts = Drain.drainsAt(drainAfter, upSince, now);
    const held = Drain.heldNotice(drainAfter, starts, now);

    yield* Ref.set(drainAt, starts);

    if (held !== null) yield* Effect.logInfo(held);

    yield* Effect.sleep(Duration.millis(starts - now)).pipe(
      Effect.andThen(
        Effect.logInfo(
          "Asked to drain: finishing the runs in hand, then stopping",
        ),
      ),
      Effect.andThen(Deferred.succeed(draining, undefined)),
      Effect.forkScoped,
    );
  });

  if (options.drain !== undefined)
    yield* options.drain.pipe(Stream.runForEach(ask), Effect.forkScoped);

  // When a run finds GitHub's rate limit spent, no lane takes new work until
  // it resets, since nearly every job reads GitHub.
  const heldUntil = yield* Ref.make(0);

  const hold = (until: number) =>
    Ref.update(heldUntil, (current) => Math.max(current, until));

  // The parts of GitHub runs are waiting on, once for each run, for the
  // status. When a run finds the REST API down, no lane but the command lane
  // takes new work until it answers again, checked every 2 minutes for every
  // lane together, since nearly every job reads it.
  const waitingOn = yield* Ref.make<ReadonlyArray<Outages.Part>>([]);
  const apiDown = yield* Ref.make(false);

  const [restUp, recheckRest] = yield* Effect.cachedInvalidateWithTTL(
    Outages.down(["rest"]).pipe(Effect.map(Option.isNone)),
    Outages.checkEvery,
  );

  const showWaiting = (
    change: (parts: ReadonlyArray<Outages.Part>) => ReadonlyArray<Outages.Part>,
  ) =>
    Ref.updateAndGet(waitingOn, change).pipe(
      Effect.flatMap((parts) =>
        status.update({
          outage: Outages.parts
            .filter((part) => parts.includes(part))
            .map((part) => Outages.names[part]),
        }),
      ),
    );

  const outage: Outage = {
    waiting: (part) => (effect) =>
      Effect.acquireUseRelease(
        showWaiting((parts) => [...parts, part]),
        () => effect,
        () =>
          showWaiting((parts) => {
            const index = parts.indexOf(part);

            return parts.filter((_, at) => at !== index);
          }),
      ),
    apiDown: recheckRest.pipe(
      Effect.andThen(Ref.getAndSet(apiDown, true)),
      Effect.flatMap((was) =>
        was
          ? Effect.void
          : Effect.logWarning(
              "GitHub's REST API isn't answering, so new runs wait for it",
            ),
      ),
    ),
  };

  const waitForApi = Effect.gen(function* () {
    while (!(yield* restUp)) yield* Effect.sleep(Outages.checkEvery);

    if (yield* Ref.getAndSet(apiDown, false))
      yield* Effect.logInfo(
        "GitHub's REST API is back, so new runs start again",
      );
  }).pipe(outage.waiting("rest"));

  // Before a claim, the machine login's limits are read, at most every 30
  // seconds for every lane together. While one is down to its reserve, no lane
  // but the command lane takes new work until it resets, so the account's
  // other users, such as publish workflows, still have the rest. What the
  // dashboard asks for goes ahead, as in the quiet hours.
  const budget = yield* Effect.cachedWithTTL(RateLimits.low(), "30 seconds");
  const pausedUntil = yield* Ref.make(0);

  // While the machine login's limits hold new runs off, the jobs that run as
  // the App still start when the App has its own limits to spend
  const holdOff = (command: boolean, laneJobs: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (!command && (yield* Ref.get(apiDown))) yield* waitForApi;

      if (!command) {
        const low = yield* budget;

        if (Option.isSome(low)) {
          const { resource, remaining, limit, reset } = low.value;

          const was = yield* Ref.getAndUpdate(pausedUntil, (current) =>
            Math.max(current, reset),
          );

          if (was < reset)
            yield* Effect.logWarning(
              `GitHub's ${resource === "core" ? "REST" : "GraphQL"} rate limit is down to ${remaining} of ${limit}, so new runs wait for it to reset at ${RateLimits.at(reset)}`,
            );
        }
      }

      const until = Math.max(
        yield* Ref.get(heldUntil),
        command ? 0 : yield* Ref.get(pausedUntil),
      );

      const now = yield* Clock.currentTimeMillis;

      if (until <= now) return laneJobs;

      const asApp = laneJobs.filter(GitHubApp.isAppJob);

      if (asApp.length > 0 && (yield* app.ready)) return asApp;

      yield* status.update({ limited: until });
      yield* Effect.logInfo(
        `Holding off new runs until GitHub's rate limit resets at ${RateLimits.at(until)}`,
      );
      yield* Effect.sleep(RateLimits.waitUntil(until, now));
      yield* status.update({ limited: null });

      return laneJobs;
    });

  // Every lane hears it's outdated at once, so only the first in each window
  // catches up. A worker that restarts on what it installed only does so once
  // it's been up a window, so an update that brings nothing newer, as before
  // the release is out, can't have it restart over and over.
  const caughtUpAt = yield* Ref.make<number | null>(null);

  const catchUp = Effect.gen(function* () {
    if (options.onOutdated === undefined) return;

    const now = yield* Clock.currentTimeMillis;

    const due = yield* Ref.modify(caughtUpAt, (last) =>
      last === null || now - last >= Duration.toMillis("15 minutes")
        ? [true, now]
        : [false, last],
    );

    if (!due || !(yield* options.onOutdated)) return;

    if (now - upSince < Duration.toMillis("15 minutes")) {
      yield* Effect.logInfo(
        "Updated, but this worker started less than 15 minutes ago, so it restarts on the next catch-up",
      );

      return;
    }

    yield* Effect.logInfo(
      "Updated: finishing the runs in hand, then restarting on the new binary",
    );
    yield* Deferred.succeed(draining, undefined);
  });

  // When the settings would choose other jobs, such as once assist settings
  // arrive, it drains and restarts on them, as after an upgrade. Settings
  // that can't be read, as while they're written, are read again next time.
  const followSettings = Effect.gen(function* () {
    const started = [...jobs].sort().join(",");

    while (!(yield* Deferred.isDone(draining))) {
      yield* Effect.sleep("1 minute");

      const now = yield* Effect.all([
        Settings.loadJobChoice(),
        Settings.load(),
      ]).pipe(
        Effect.map(([nowChoice, nowSettings]) =>
          jobsFor(handlers, nowChoice, nowSettings),
        ),
        Effect.option,
      );

      if (Option.isNone(now) || [...now.value].sort().join(",") === started)
        continue;

      yield* Effect.logInfo(
        `The settings now choose ${now.value.join(", ")}: finishing the runs in hand, then restarting on them`,
      );
      yield* Deferred.succeed(draining, undefined);
    }
  });

  yield* Effect.logInfo(`Waiting for runs of ${jobs.join(", ")}`);

  if (machine.only)
    yield* Effect.logInfo(
      `Only keeping this machine current, with dot up ${machine.stages.join(", ")}`,
    );
  else if (machine.jobs !== undefined)
    yield* Effect.logInfo(
      `Only taking ${machine.jobs.join(", ")}, plus this machine's dot up ${machine.stages.join(", ")}`,
    );

  yield* status.write;

  // What needs a person: parked jobs and heals from the last day that asked.
  const attention = Effect.gen(function* () {
    const since = (yield* Clock.currentTimeMillis) - Duration.toMillis("1 day");
    const parked = yield* client.work.parked();
    const heals = yield* client.work.heals({ query: { since } });

    yield* status.update({
      parked: parked.map(({ job }) => job),
      asking: heals.filter(({ heal }) => heal?.decision === "ask").length,
    });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logDebug("Couldn't read what needs attention", cause),
    ),
  );

  // How the worker is set up to heal, read each time so the dashboard follows
  // its settings. Settings that can't be read leave the last ones shown. A
  // service's PATH can leave out the OpenCode command its heals need, which
  // would fail every decision and agent, so the status says when it's missing.
  // Where its Inbox is published, read now and then, as it can move when the
  // Inbox restarts
  const inbox = yield* Effect.cachedWithTTL(InboxAddress.read, "10 minutes");

  const agents = Settings.load().pipe(
    Effect.tap((settings) => {
      const command = Settings.openCodeCommand(settings);

      return status.update({
        missing: command === null || which(command) !== null ? [] : [command],
      });
    }),
    Effect.flatMap((settings) =>
      inbox.pipe(
        Effect.map((address) => ({
          agents: Settings.agentSetup(settings, address),
        })),
      ),
    ),
    Effect.catchCause((cause) =>
      Effect.logDebug("Couldn't read the agents to report", cause).pipe(
        Effect.as({}),
      ),
    ),
  );

  // Whether it's the quiet hours in the settings, read each time like the
  // agents. Settings that can't be read leave the worker working.
  const quiet = Effect.gen(function* () {
    const hours = (yield* Settings.load()).quietHours;

    return (
      hours !== undefined &&
      Settings.isQuiet(hours, yield* Clock.currentTimeMillis)
    );
  }).pipe(Effect.orElseSucceed(() => false));

  // Each lane's claim is held by the server until a run is queued for it, up
  // to `pollInterval`, so a queued run starts straight away. An older server
  // answers straight away, so the rest of the lane's interval is waited out
  // here. The command lane's is shorter, so it leaves reporting the agents and
  // what needs attention to the others. In the quiet hours the other lanes
  // still ask, for no jobs, so the server keeps counting the worker as live,
  // and what they'd have run waits in the queue until the hours end.
  const lane = (name: Domain.Lane, laneJobs: ReadonlyArray<string>) => {
    const command = name === "command";
    const wait = command ? commandPollInterval : pollInterval;
    // Runs that hand their work to an agent free these lanes once it's going
    const frees = command || name === "agent";
    const short = shortLanes.has(name);

    const next = Effect.gen(function* () {
      // `dot up` only needs git, so the machine lane doesn't wait on GitHub
      const claimable =
        name === "machine" ? laneJobs : yield* holdOff(command, laneJobs);

      const setup = command ? {} : { ...(yield* agents), machine };
      const resting = command ? false : yield* quiet;
      const started = yield* Clock.currentTimeMillis;

      const { run } = yield* client.work.claim({
        payload: {
          jobs: resting ? [] : claimable,
          protocol: Api.protocol,
          wait: Math.round(Duration.toSeconds(pollInterval)),
          ...setup,
        },
      });

      // Only the lanes that check the quiet hours say whether it's them
      if (command) yield* status.update({ reachable: true });
      else yield* status.update({ reachable: true, quiet: resting });

      return { run, started };
    }).pipe(
      Effect.flatMap(({ run, started }) =>
        Option.match(Option.fromNullishOr(run), {
          onNone: () =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) =>
                Effect.sleep(remaining(wait, now - started)),
              ),
              Effect.andThen(command ? Effect.void : attention),
            ),
          onSome: (claimed) => {
            const counted = status.started(claimed.job).pipe(
              Effect.andThen(
                execute(
                  Option.getOrElse(
                    Record.get(handlers, claimed.job),
                    (): Handler => () =>
                      Effect.fail(`This worker can't run ${claimed.job}`),
                  ),
                  claimed,
                  heartbeatInterval,
                  hold,
                  outage,
                  app,
                ),
              ),
              Effect.flatMap((failed) => status.finished(claimed.job, failed)),
            );

            // Counted until it ends, even beside its lane, as that's what a
            // drain waits for
            const running = short
              ? counted
              : Effect.acquireUseRelease(
                  Ref.update(holding, (count) => count + 1),
                  () => counted,
                  () => Ref.update(holding, (count) => count - 1),
                );

            if (!frees) return running;

            // The run goes on beside the lane, which waits only until the run
            // frees it or ends. It stops with the worker, and a drain waits
            // for it.
            return Effect.gen(function* () {
              const freed = yield* Deferred.make<void>();

              const fiber = yield* running.pipe(
                Effect.provideService(
                  Lane.Release,
                  Deferred.succeed(freed, undefined).pipe(Effect.asVoid),
                ),
                FiberSet.run(beside),
              );

              yield* Effect.raceFirst(
                Fiber.await(fiber),
                Deferred.await(freed),
              );
            });
          },
        }),
      ),
      Effect.catchTag("WorkerOutdated", (outdated) =>
        Effect.logWarning(`${outdated.message}: update upkeep-git`).pipe(
          Effect.andThen(catchUp),
          Effect.andThen(Effect.sleep(wait)),
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Couldn't ask the server for work", cause).pipe(
          Effect.andThen(status.update({ reachable: false })),
          Effect.andThen(Effect.sleep(wait)),
        ),
      ),
    );

    // Draining, a lane stops after the run it has, but a short lane keeps
    // taking runs while a longer one keeps the worker up anyway, so a bump
    // or an agent doesn't hold up shepherd, CI and notifications as well.
    // Once the last longer run ends, it stops after the one it has.
    const goesOn = Effect.gen(function* () {
      if (!(yield* Deferred.isDone(draining))) return true;

      return short && (yield* Ref.get(holding)) > 0;
    });

    return Effect.gen(function* () {
      while (yield* goesOn) yield* next;
    });
  };

  // A job only waits behind the jobs in its own lane; one the catalogue
  // doesn't know takes turns with the jobs that push to repositories.
  const laneOf = (job: string) =>
    Catalogue.jobs.find((known) => known.id === job)?.lane ?? "repos";

  const lanes = Domain.Lane.literals
    .map((name) => [name, jobs.filter((job) => laneOf(job) === name)] as const)
    .filter(([, jobsInLane]) => jobsInLane.length > 0);

  yield* Effect.logInfo(
    `Running the ${lanes.map(([name]) => name).join(", ")} lanes`,
  );

  // Heals run side by side, as many as the settings allow, so a drift review
  // handed off for several repositories isn't worked through one at a time.
  // So do quick jobs, checks and surveys, so CI doesn't wait behind a drift
  // review or Shepherd behind Attention, and surveys of different
  // repositories go together. The server keeps two copies off the same work.
  const copies = (name: Domain.Lane) => {
    switch (name) {
      case "heal":
        return loaded.heal?.sessions ?? 3;
      case "quick":
        return loaded.lanes?.quick ?? 2;
      case "checks":
        return loaded.lanes?.checks ?? 2;
      case "survey":
        return loaded.lanes?.survey ?? 3;
      default:
        return 1;
    }
  };

  // Telling you what's new that needs you runs beside the lanes, once a minute,
  // and so do following the desktop's Omarchy theme, the permission prompts
  // its agents wait on and your Inbox replies to heals left for you. Telling you is held in the quiet hours, so
  // what came up overnight is told when they end.
  const notify = (yield* Notify.make).pipe(
    Effect.when(Effect.map(quiet, (resting) => !resting)),
    Effect.repeat(Schedule.spaced("1 minute")),
  );

  const working = Effect.all(
    lanes.flatMap(([name, laneJobs]) =>
      Array.from({ length: copies(name) }, () => lane(name, laneJobs)),
    ),
    { concurrency: "unbounded", discard: true },
  ).pipe(
    Effect.andThen(FiberSet.awaitEmpty(beside)),
    Effect.andThen(Effect.logInfo("Drained: every run has finished")),
  );

  // Past the drain's limit, the lanes' runs are interrupted by losing the
  // race, and the ones beside them here
  const cutOff = Deferred.await(draining).pipe(
    Effect.andThen(Effect.sleep(options.drainLimit ?? "2 hours")),
    Effect.andThen(
      Effect.logInfo(
        "Still draining at the limit: interrupting the runs left, so they run again",
      ),
    ),
    Effect.andThen(FiberSet.clear(beside)),
    Effect.andThen(FiberSet.awaitEmpty(beside)),
  );

  return yield* Effect.raceFirst(
    Effect.raceFirst(working, cutOff),
    Effect.all(
      [
        notify,
        Theme.follow,
        Prompts.follow,
        Schedules.follow,
        InboxReplies.follow,
        followSettings,
        ...(jobs.includes(Catalogue.assist.id) ? [AssistReviews.follow] : []),
        ...(jobs.includes(Catalogue.shepherdFix.id)
          ? [ShepherdReports.follow]
          : []),
        ...(jobs.includes(Catalogue.sourceReview.id)
          ? [ProposalQuestions.follow]
          : []),
      ],
      { concurrency: "unbounded", discard: true },
    ),
  );
}, Effect.scoped);

/**
 * Run a job on this machine, printing its log, without a worker. `repos`
 * reads the repositories tracked for a job, narrowed to `repo` when given.
 */
export const runLocal = (
  handler: Handler,
  release: Domain.Release | null,
  repos: (job?: Domain.JobId) => Effect.Effect<ReadonlyArray<string>, unknown>,
  repo: string | null = null,
) =>
  handler(release, null).pipe(
    Effect.provide([Reporter.local(narrowTo(repo, repos)), RunLog.console]),
  );
