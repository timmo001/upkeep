/**
 * The Live tags' handlers on the server's one RPC group. The view is open to
 * any authenticated caller, whatever its scope.
 */
import { Service } from "@upkeep/api/live/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const live = yield* Service;

    return Layer.mergeAll(
      ServerRpcs.toLayerHandler("live.snapshot", (input) =>
        live.snapshot(input),
      ),
      ServerRpcs.toLayerHandler("live.changes", (input) => live.changes(input)),
      ServerRpcs.toLayerHandler("live.explain", (input) => live.explain(input)),
    );
  }),
);
