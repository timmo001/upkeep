/**
 * Ends the sessions a start left half made, once their run is over. A retry of
 * the run carries one on, but a run that gave up, or one closed after its
 * worker was killed, would leave the agent working by itself. Swept on a timer,
 * since a restarted worker's run is still leased when the worker comes back.
 */
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { OpenCode } from "@upkeep/opencode-client/Client";
import { Duration, Effect, Layer, Option, Schedule } from "effect";
import { abandonedMetadata, cutShort, markingOfSession } from "./meta.ts";

const every = Duration.minutes(5);

export const sweep = Effect.gen(function* () {
  const oc = yield* OpenCode;
  const runs = yield* Runs;
  const log = yield* Log;

  for (const info of (yield* oc.list()).filter(cutShort)) {
    const run = Option.getOrUndefined(markingOfSession(info))?.run;

    if (run === undefined) continue;

    const over = yield* runs.get({ run }).pipe(
      Effect.as(false),
      // A finished run is gone from Runs, and so is one this server never had,
      // such as another server's whose worker shares this OpenCode
      Effect.catchTag("RunNotFound", () =>
        Effect.map(
          log.read({ run, limit: 1 }),
          (page) => page.entries.length > 0,
        ),
      ),
    );

    if (!over) continue;

    yield* oc.update(info.id, {
      archived: true,
      metadata: abandonedMetadata,
    });
    yield* oc.interrupt(info.id);
    yield* Effect.logInfo(
      `Ended session ${info.id}, left part-started by run ${run}`,
    );
  }
});

export const layer = Layer.effectDiscard(
  sweep.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Couldn't end sessions left by finished runs", cause),
    ),
    Effect.repeat(Schedule.spaced(every)),
    Effect.forkScoped,
  ),
);
