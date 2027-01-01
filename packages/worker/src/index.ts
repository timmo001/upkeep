/**
 * The Upkeep worker, as the CLI's `upkeep worker` runs it: W1's runtime
 * dialling the server's channel, reaching GitHub over `fetch`, until a
 * self-update or a SIGHUP has drained it (`Worker.stopped`, with why), when
 * the command exits so the service manager restarts it on the new binary. Its
 * steps are the ones `steps/registry.ts` registers.
 */
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import * as Runtime from "./runtime/Runtime.ts";
import { Worker } from "./runtime/Worker.ts";

export type { Options } from "./runtime/Runtime.ts";

export type { StopReason } from "./runtime/Worker.ts";

export { version } from "./runtime/version.ts";

/**
 * What the process that owns the worker is told while the worker's scope is
 * still open, as `work` returns only once it has closed.
 */
export interface Watch {
  /** A signal the worker acts on has come. */
  readonly signalled: (signal: "SIGHUP" | "SIGTERM") => void;
  /** The drain is over and the scope is about to close. */
  readonly drained: () => void;
}

// Never removed: they must still hear while the scope closes
const listen = (watch: Watch) =>
  Effect.sync(() => {
    process.on("SIGHUP", () => watch.signalled("SIGHUP"));
    process.once("SIGTERM", () => watch.signalled("SIGTERM"));
  });

/**
 * Runs the worker until it's interrupted, or it's been drained, and says why.
 * A worker started from a session's shell holds that session's plugin token,
 * which every program it runs would inherit: an `upkeep` called by one would
 * then call as the plugin (the CLI takes `UPKEEP_PLUGIN_TOKEN` when
 * `UPKEEP_TOKEN` isn't set) instead of through the machine's worker pairing,
 * so it is cleared before anything is spawned.
 */
export const work = (options: Runtime.Options, watch: Watch) =>
  Effect.sync(() => {
    delete process.env["UPKEEP_PLUGIN_TOKEN"];
  }).pipe(
    Effect.andThen(
      Effect.flatMap(Worker, (worker) =>
        // Once the layer is built, so a SIGHUP heard here is one the worker
        // drains on
        listen(watch).pipe(
          Effect.andThen(worker.stopped),
          Effect.tap(() => Effect.sync(watch.drained)),
        ),
      ).pipe(
        Effect.provide(
          Runtime.layer(options).pipe(Layer.provide(FetchHttpClient.layer)),
        ),
      ),
    ),
  );
