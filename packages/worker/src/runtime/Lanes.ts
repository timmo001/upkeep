/**
 * Lane accounting and the claim loop. A worker has `placement.lanes` lanes
 * when it takes runs and offers a step, none otherwise; a claim asks for the
 * free ones.
 * One fiber makes every claim, so one is in flight at a time, and a trigger
 * that arrives during one (a nudge, a run ending, a new link) claims once
 * more after it. Nothing is stopped when the lanes shrink below the runs
 * running; nothing new is claimed until they've caught up. A drain waits for
 * the claim in flight, which starts nothing once the drain has begun: what it
 * leased goes back to the queue.
 */
import {
  Context,
  Duration,
  Effect,
  Layer,
  Queue,
  Ref,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";
import { Executor } from "./Executor.ts";
import { Hello, Identity, State } from "./Hello.ts";
import { ServerClient } from "./Server.ts";

/** How often a connected worker asks for work with nothing to prompt it. */
export const poll = Duration.seconds(60);

export class Lanes extends Context.Service<
  Lanes,
  {
    /** Asks for work now, or once more after the claim in flight. */
    readonly trigger: Effect.Effect<void>;
    /** Takes the lane change the dashboard made, then claims. Returns once the refresh is done. */
    readonly nudge: Effect.Effect<void>;
    readonly freeLanes: Effect.Effect<number>;
    /** Stops claiming for good, for a self-update, and returns once any claim in flight has ended, starting nothing. */
    readonly drain: Effect.Effect<void>;
    readonly draining: Effect.Effect<boolean>;
  }
>()("@upkeep/worker/runtime/Lanes/Lanes") {}

export const layer = Layer.effect(
  Lanes,
  Effect.gen(function* () {
    const hello = yield* Hello;
    const client = yield* ServerClient;
    const executor = yield* Executor;
    const { machine } = yield* Identity;
    const wake = yield* Queue.sliding<void>(1);
    const draining = yield* Ref.make(false);
    const claiming = yield* Semaphore.make(1);

    const trigger = Effect.asVoid(Queue.offer(wake, undefined));

    const freeLanes = Effect.gen(function* () {
      const state = yield* SubscriptionRef.get(hello.state);

      if (
        !State.$is("Connected")(state) ||
        !state.placement.takesRuns ||
        hello.steps.length === 0
      )
        return 0;

      const running = yield* executor.running;

      return Math.max(0, state.placement.lanes - running.length);
    });

    const claim = Effect.gen(function* () {
      if (yield* Ref.get(draining)) return;

      const free = yield* freeLanes;

      if (free === 0) return;

      const runs = yield* client["runs.claim"]({ machine, lanes: free }).pipe(
        Effect.catch((error) =>
          Effect.logDebug(`Couldn't claim runs: ${error._tag}`).pipe(
            Effect.as([]),
          ),
        ),
      );

      // A drain that began while the claim was in flight is waiting on this
      // one: the runs it leased aren't started, and go back to the queue at
      // once, for another machine or for this one when it's back
      if (yield* Ref.get(draining)) {
        if (runs.length > 0) {
          yield* Effect.logInfo(
            `Draining, so ${runs.map((run) => run.id).join(", ")} go back to the queue`,
          );

          yield* Effect.forEach(
            runs,
            (run) =>
              client["runs.release"]({
                run: run.id,
                machine,
                resume: false,
              }).pipe(
                Effect.catch((error) =>
                  Effect.logWarning(
                    `Couldn't give ${run.id} back: ${error._tag}; its lease will lapse`,
                  ),
                ),
              ),
            { discard: true },
          );
        }

        return;
      }

      const taken = runs.slice(0, free);

      if (runs.length > free)
        yield* Effect.logError(
          `The server leased ${runs.length} runs for ${free} lanes, so ${runs
            .slice(free)
            .map((run) => run.id)
            .join(", ")} will lapse`,
        );

      for (const run of taken) {
        if (run.machine !== undefined && run.machine !== machine) {
          yield* Effect.logError(
            `${run.id} is placed on ${run.machine}, so this machine won't run it`,
          );

          continue;
        }

        yield* executor.start(run);
      }
    });

    const nudge = Effect.gen(function* () {
      yield* client["machines.get"]({ machine }).pipe(
        Effect.flatMap((found) => hello.setPlacement(found.placement)),
        Effect.catch((error) =>
          Effect.logDebug(`Couldn't refresh the placement: ${error._tag}`),
        ),
      );

      yield* trigger;
    });

    yield* Queue.take(wake).pipe(
      Effect.raceFirst(Effect.sleep(poll)),
      Effect.andThen(claiming.withPermits(1)(claim)),
      Effect.forever,
      Effect.forkScoped,
    );

    yield* SubscriptionRef.changes(hello.state).pipe(
      Stream.filter(State.$is("Connected")),
      Stream.runForEach(() => trigger),
      Effect.forkScoped,
    );

    yield* Stream.fromPubSub(executor.ended).pipe(
      Stream.runForEach(() => trigger),
      Effect.forkScoped,
    );

    return Lanes.of({
      trigger,
      nudge,
      freeLanes,
      drain: Ref.set(draining, true).pipe(
        Effect.andThen(claiming.withPermits(1)(Effect.void)),
      ),
      draining: Ref.get(draining),
    });
  }),
);
