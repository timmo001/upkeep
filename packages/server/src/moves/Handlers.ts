/**
 * The Moves tags' handlers on the server's one RPC group. Reading is for any
 * authenticated caller; starting and cancelling a move are for the dashboard,
 * CLI, plugin and workers, which is how `dot session` reaches them.
 */
import { Service } from "@upkeep/api/moves/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

const editors = ["dashboard", "cli", "plugin", "worker"] as const;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const moves = yield* Service;

    return Layer.mergeAll(
      ServerRpcs.toLayerHandler("moves.list", () => moves.list()),
      ServerRpcs.toLayerHandler("moves.changes", () => moves.changes()),
      ServerRpcs.toLayerHandler("moves.start", (input) =>
        requireScope(...editors).pipe(Effect.andThen(moves.start(input))),
      ),
      ServerRpcs.toLayerHandler("moves.cancel", (input) =>
        requireScope(...editors).pipe(Effect.andThen(moves.cancel(input))),
      ),
    );
  }),
);
