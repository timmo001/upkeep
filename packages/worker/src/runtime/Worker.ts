/**
 * The worker's own life: `stopped` completes after the worker has drained,
 * with why, which is what the CLI's `upkeep worker` awaits before it exits so
 * the service manager restarts it on the new binary. A self-update stops it
 * as `update`; a SIGHUP, which the package's upgrade and `systemctl reload`
 * send, only asks (`hangups` has one entry for each), and the handlers drain
 * it as `hangup`, a later one cutting the drain's wait short. The listener
 * stays for the worker's whole life, so a second SIGHUP while it drains
 * doesn't kill it as an unhandled one would. `Runtime.layer` provides it
 * beside everything else.
 */
import { Context, Deferred, Effect, Layer, Queue } from "effect";

/** Why a drained worker stopped. */
export type StopReason = "update" | "hangup";

export class Worker extends Context.Service<
  Worker,
  {
    /** Completes once the worker has been told to stop, and has drained. */
    readonly stopped: Effect.Effect<StopReason>;
    readonly stop: (reason: StopReason) => Effect.Effect<void>;
    /** One entry per SIGHUP: the first asks the worker to drain, each later one to stop waiting and restart now. */
    readonly hangups: Queue.Dequeue<void>;
    /** What a SIGHUP does. */
    readonly hangup: Effect.Effect<void>;
  }
>()("@upkeep/worker/runtime/Worker/Worker") {}

export const layer = Layer.effect(
  Worker,
  Effect.gen(function* () {
    const done = yield* Deferred.make<StopReason>();
    const hangups = yield* Queue.unbounded<void>();

    const hangup = Queue.offer(hangups, undefined).pipe(Effect.asVoid);

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const onHangup = () => {
          Queue.offerUnsafe(hangups, undefined);
        };

        process.on("SIGHUP", onHangup);

        return onHangup;
      }),
      (onHangup) =>
        Effect.sync(() => {
          process.off("SIGHUP", onHangup);
        }),
    );

    return Worker.of({
      stopped: Deferred.await(done),
      stop: (reason) => Deferred.succeed(done, reason).pipe(Effect.asVoid),
      hangups,
      hangup,
    });
  }),
);
