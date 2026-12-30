/**
 * The worker's step registry: every step this worker can run, each given
 * what it needs from the runtime around it, once, when the worker starts:
 * `noop`, which `upkeep selftest` runs; `labels`, whose `Host` is built here
 * from W1's run log, GitHub access and config and W4's checkouts; W3's
 * `agent` and `review`, which take the runtime's `AgentRun`; W5's `deps`,
 * `bump`, `sync` and `stalled-updates`, which share one `Host` built here
 * from the run log, GitHub access, config, `Tracked` and the server's parks;
 * and W6's to W9's steps, which take the runtime's services as they are.
 *
 * Every worker offers the steps that start agents (`agent`, `review`,
 * `wiki-check`, `shepherd`); the server gives them only to a machine with a
 * session runner. Nothing tells the server that `model-check` reads the
 * models this machine's OpenCode serves, so only a worker with `opencode`
 * among its tools offers it. A step's folder is its id but for
 * `daily-summary` (`summary/`), `commits-since` (`commits/`),
 * `projects-candidates` (`projects/`), `model-check` (`models/`),
 * `stalled-updates` (`stalled/`), `wiki-filing` (`wiki/`), `machine-stages`
 * (`machines/`), `hass-scan` (`hass/`), `kestrel-health` (`kestrel/`) and
 * `heal` (`heal/`).
 */
import { Service as GitHubService } from "@upkeep/api/github/Service";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { StepFailed } from "@upkeep/api/steps";
import { Effect, Layer, Option, Predicate } from "effect";
import { Checkouts } from "../checkouts/Checkouts.ts";
import { WorkerConfig } from "../runtime/Config.ts";
import { GitHubAccess, githubFailure } from "../runtime/GitHub.ts";
import { toolsOf } from "../runtime/Hello.ts";
import { type Level, RunLog } from "../runtime/RunLog.ts";
import { CurrentRun, registerSteps } from "../runtime/Steps.ts";
import { Tracked } from "../runtime/Tracked.ts";
import * as Activity from "./activity/index.ts";
import * as Agent from "./agent/index.ts";
import * as Alerts from "./alerts/index.ts";
import * as Bump from "./bump/index.ts";
import * as CatchUp from "./catch-up/index.ts";
import * as Ci from "./ci/index.ts";
import * as CommitsSince from "./commits/index.ts";
import * as DecisionCheck from "./decision-check/index.ts";
import { Host as DepsHost } from "./deps/Host.ts";
import * as Deps from "./deps/index.ts";
import * as Drift from "./drift/index.ts";
import * as HassScan from "./hass/index.ts";
import * as Heal from "./heal/index.ts";
import * as KestrelHealth from "./kestrel/index.ts";
import { LabelsConfig, sectionKey } from "./labels/config.ts";
import { Host as LabelsHost } from "./labels/Host.ts";
import * as Labels from "./labels/index.ts";
import * as MachineStages from "./machines/index.ts";
import * as ModelCheck from "./models/index.ts";
import * as Noop from "./noop/index.ts";
import * as Notifications from "./notifications/index.ts";
import * as ProjectsCandidates from "./projects/index.ts";
import * as Releases from "./releases/index.ts";
import * as Review from "./review/index.ts";
import * as ReviewSettle from "./review-settle/index.ts";
import * as Shepherd from "./shepherd/index.ts";
import * as Skills from "./skills/index.ts";
import * as StalledUpdates from "./stalled/index.ts";
import * as DailySummary from "./summary/index.ts";
import * as Sync from "./sync/index.ts";
import * as Triage from "./triage/index.ts";
import * as WikiFiling from "./wiki/index.ts";
import * as WikiCheck from "./wiki-check/index.ts";

/**
 * A line into the run the step is in. The host is built once, but
 * `registerSteps` provides `CurrentRun` around every check and act, so a line
 * finds its run when it's written.
 */
const lineTo = (runLog: RunLog["Service"], level: Level) => (text: string) =>
  Effect.serviceOption(CurrentRun).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.logWarning(`Outside a run: ${text}`),
        onSome: (current) => runLog.write(current.run.id, level, text),
      }),
    ),
  );

const labelsHost = Layer.effect(
  LabelsHost,
  Effect.gen(function* () {
    const runLog = yield* RunLog;
    const access = yield* GitHubAccess;
    const checkouts = yield* Checkouts;
    const worker = yield* WorkerConfig;
    const config = yield* worker.section(sectionKey, LabelsConfig);

    return LabelsHost.of({
      log: {
        info: lineTo(runLog, "info"),
        warn: lineTo(runLog, "warn"),
        error: lineTo(runLog, "error"),
      },
      github: (input) => access.client(input),
      failure: (error) => githubFailure("labels", error),
      config: Effect.succeed(config),
      // The manifest's CLI runs from the checkout, so its packages go in first
      checkout: ({ repo, name }) =>
        checkouts
          .worktree({ repo, name, outside: "a commit on the default branch" })
          .pipe(
            Effect.tap((worktree) => checkouts.install(worktree)),
            Effect.mapError(
              (error) =>
                new StepFailed({
                  step: "labels",
                  message: `Couldn't check out ${repo}: ${error.message}`,
                  transient: Predicate.isTagged(error, "GitFailed"),
                }),
            ),
          ),
    });
  }),
);

/** W5's one host for `deps`, `bump`, `sync` and `stalled-updates`. */
const depsHost = Layer.effect(
  DepsHost,
  Effect.gen(function* () {
    const runLog = yield* RunLog;
    const access = yield* GitHubAccess;
    const app = yield* GitHubService;
    const worker = yield* WorkerConfig;
    const tracked = yield* Tracked;
    const runs = yield* Runs;

    return DepsHost.of({
      log: {
        info: lineTo(runLog, "info"),
        warn: lineTo(runLog, "warn"),
        error: lineTo(runLog, "error"),
      },
      github: (input) => access.client(input),
      user: Effect.suspend(() => access.asUser()),
      // Unknown counts as not installed, so nothing is said as the user
      appInstalled: (repo) =>
        app.token({ repo, use: "comment" }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      failure: githubFailure,
      // A bad section fails the step reading it, which isn't always the key
      // (`stalled-updates` reads `stalled`)
      section: (key, schema) =>
        worker.section(key, schema).pipe(
          Effect.catchTag("ConfigInvalid", (error) =>
            Effect.serviceOption(CurrentRun).pipe(
              Effect.flatMap((current) =>
                Effect.fail(
                  new StepFailed({
                    step: Option.match(current, {
                      onNone: () => key,
                      onSome: (run) => run.step,
                    }),
                    message: error.message,
                    transient: false,
                  }),
                ),
              ),
            ),
          ),
        ),
      tracked: Effect.suspend(() => tracked.repos()),
      parks: Effect.suspend(() => runs.parks()),
    });
  }),
);

const steps = [
  Noop.step,
  Labels.step,
  Agent.step,
  Review.step,
  Releases.step,
  Ci.step,
  Notifications.step,
  Activity.step,
  DailySummary.step,
  CatchUp.step,
  CommitsSince.step,
  ProjectsCandidates.step,
  Drift.step,
  Skills.step,
  Deps.step,
  Alerts.step,
  Bump.step,
  Sync.step,
  StalledUpdates.step,
  WikiFiling.step,
  WikiCheck.step,
  DecisionCheck.step,
  MachineStages.step,
  HassScan.step,
  Triage.step,
  KestrelHealth.step,
  Heal.step,
  Shepherd.step,
  ReviewSettle.step,
] as const;

const withOpenCode = [...steps, ModelCheck.step] as const;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const tools = yield* toolsOf(yield* WorkerConfig);

    return registerSteps<
      Effect.Services<ReturnType<(typeof withOpenCode)[number]["act"]>>
    >(tools.includes("opencode") ? withOpenCode : steps);
  }),
).pipe(Layer.provide(Layer.merge(labelsHost, depsHost)));
