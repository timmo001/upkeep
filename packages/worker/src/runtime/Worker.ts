/**
 * The worker's own life: `stopped` completes after a self-update has drained
 * it, which is what the CLI's `upkeep worker` awaits to exit 0, so the
 * service manager restarts it on the new binary. `Runtime.layer` provides it
 * beside everything else.
 */
import { Context, Deferred, Effect, Layer } from "effect";

export class Worker extends Context.Service<
  Worker,
  {
    /** Completes once the worker has been told to stop, and has drained. */
    readonly stopped: Effect.Effect<void>;
    readonly stop: Effect.Effect<void>;
  }
>()("@upkeep/worker/runtime/Worker/Worker") {}

export const layer = Layer.effect(
  Worker,
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>();

    return Worker.of({
      stopped: Deferred.await(done),
      stop: Deferred.succeed(done, undefined).pipe(Effect.asVoid),
    });
  }),
);
