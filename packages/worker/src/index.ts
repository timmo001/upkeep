/**
 * The Upkeep worker, as the CLI's `upkeep worker` runs it: W1's runtime
 * dialling the server's channel, reaching GitHub over `fetch`, until a
 * self-update has drained it (`Worker.stopped`), when the command exits 0 so
 * the service manager restarts it on the new binary. It registers no steps
 * yet; the step parts add theirs through `steps/registry.ts`.
 */
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import * as Runtime from "./runtime/Runtime.ts";
import { Worker } from "./runtime/Worker.ts";

export type { Options } from "./runtime/Runtime.ts";

export { version } from "./runtime/version.ts";

/** Runs the worker until it's interrupted, or a self-update stops it. */
export const work = (options: Runtime.Options) =>
  Effect.flatMap(Worker, (worker) => worker.stopped).pipe(
    Effect.provide(
      Runtime.layer(options).pipe(Layer.provide(FetchHttpClient.layer)),
    ),
  );
