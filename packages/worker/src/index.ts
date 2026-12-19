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

/** Runs the worker until it's interrupted, or it's been drained, and says why. */
export const work = (options: Runtime.Options) =>
  Effect.flatMap(Worker, (worker) => worker.stopped).pipe(
    Effect.provide(
      Runtime.layer(options).pipe(Layer.provide(FetchHttpClient.layer)),
    ),
  );
