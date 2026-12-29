/**
 * The Daily summary's handlers: any session or shell may add a small fix it
 * pushed, a worker records what its runs push, and reading is open.
 */
import { ServerRpcs } from "@upkeep/api/server";
import { Service } from "@upkeep/api/summary/Service";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const summary = yield* Service;

    return Layer.mergeAll(
      ServerRpcs.toLayerHandler("summary.add", (input) =>
        requireScope("worker", "plugin", "cli").pipe(
          Effect.andThen(summary.add(input)),
        ),
      ),
      ServerRpcs.toLayerHandler("summary.record", (input) =>
        requireScope("worker").pipe(Effect.andThen(summary.record(input))),
      ),
      ServerRpcs.toLayerHandler("summary.since", (input) =>
        summary.since(input),
      ),
    );
  }),
);
