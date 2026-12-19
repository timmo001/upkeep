/**
 * Parking a repository for a drift run, shared with the steps that follow
 * drift's rule (a failure that belongs to one repository parks that
 * repository for this automation for 24 hours, is logged, and the rest carry
 * on). Under `hold` nothing is parked: the log says what would be.
 */
import type { RepoSlug } from "@upkeep/api/ids";
import { Service as Runs } from "@upkeep/api/runs/Service";
import type { StepFailed } from "@upkeep/api/steps";
import { Clock, DateTime, Effect, Option } from "effect";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import type { RepoProblem } from "./Problem.ts";

export const parkFor = 24 * 60 * 60 * 1000;

export const park = Effect.fn("drift.park")(function* (
  repo: RepoSlug,
  problem: RepoProblem,
  hold: boolean,
) {
  const log = yield* RunLog;

  if (hold)
    return yield* log.warn(`${repo} would be parked: ${problem.message}`);

  const runs = yield* Runs;
  const current = yield* CurrentRun;
  const now = yield* Clock.currentTimeMillis;

  yield* runs.park({
    repo,
    automation: current.automation,
    reason: problem.message === "" ? "failed" : problem.message,
    until: DateTime.makeUnsafe(now + parkFor),
  });

  yield* log.warn(`Parked ${repo} for 24 hours: ${problem.message}`);
});

/** A repository's problem parks it and gives none; anything else carries on up. */
export const parked = <A, R>(
  repo: RepoSlug,
  hold: boolean,
  effect: Effect.Effect<A, RepoProblem | StepFailed, R>,
) =>
  effect.pipe(
    Effect.map(Option.some),
    Effect.catchTag("RepoProblem", (problem) =>
      park(repo, problem, hold).pipe(Effect.as(Option.none<A>())),
    ),
  );
