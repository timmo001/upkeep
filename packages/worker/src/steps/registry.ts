/**
 * The worker's step registry: every step this worker can run, each given
 * what it needs from the runtime around it, once, when the worker starts.
 * Steps join as their parts merge; so far `noop`, which `upkeep selftest`
 * runs, `labels`, whose `Host` is built
 * here from W1's run log, GitHub access and config and W4's checkouts, and
 * W3's `agent` and `review`, which take the runtime's `AgentRun`. Every
 * worker offers those two; the server gives agent steps only to a machine
 * with a session runner.
 */
import { StepFailed } from "@upkeep/api/steps";
import { Effect, Layer, Option, Predicate } from "effect";
import { Checkouts } from "../checkouts/Checkouts.ts";
import { WorkerConfig } from "../runtime/Config.ts";
import { GitHubAccess, githubFailure } from "../runtime/GitHub.ts";
import { type Level, RunLog } from "../runtime/RunLog.ts";
import { CurrentRun, registerSteps } from "../runtime/Steps.ts";
import * as Agent from "./agent/index.ts";
import { LabelsConfig, sectionKey } from "./labels/config.ts";
import { Host as LabelsHost } from "./labels/Host.ts";
import * as Labels from "./labels/index.ts";
import * as Noop from "./noop/index.ts";
import * as Review from "./review/index.ts";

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
        checkouts.worktree({ repo, name }).pipe(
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

const steps = [Noop.step, Labels.step, Agent.step, Review.step] as const;

export const layer = registerSteps<
  Effect.Services<ReturnType<(typeof steps)[number]["act"]>>
>(steps).pipe(Layer.provide(labelsHost));
