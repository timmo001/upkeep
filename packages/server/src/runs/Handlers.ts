/**
 * The Runs tags' handlers on the server's one RPC group. Reads and `changes`
 * are open to any authenticated caller; a worker claims and reports only for
 * its own machine; `queue` over RPC is for by-hand runs from the dashboard,
 * CLI and plugin, each as itself.
 */
import { Unauthorized, type TokenScope } from "@upkeep/api/infra/Schema";
import type { Fired } from "@upkeep/api/runs/Schema";
import { Service } from "@upkeep/api/runs/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer, Predicate } from "effect";
import { requireMachine, requireScope } from "../tokens/scope.ts";

const editors = ["dashboard", "cli", "plugin"] as const;

/** What a by-hand firing says it came from, for each scope that may queue one. */
const byHandFrom: Readonly<
  Record<TokenScope, Extract<Fired, { _tag: "ByHand" }>["by"] | undefined>
> = {
  dashboard: "dashboard",
  cli: "cli",
  plugin: "session",
  worker: undefined,
};

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const runs = yield* Service;

    return Layer.mergeAll(
      ServerRpcs.toLayerHandler("runs.get", (input) => runs.get(input)),
      ServerRpcs.toLayerHandler("runs.list", (input) => runs.list(input)),
      ServerRpcs.toLayerHandler("runs.parks", () => runs.parks()),
      ServerRpcs.toLayerHandler("runs.workTime", () => runs.workTime()),
      ServerRpcs.toLayerHandler("runs.changes", () => runs.changes()),
      ServerRpcs.toLayerHandler("runs.claim", (input) =>
        requireMachine(input.machine).pipe(Effect.andThen(runs.claim(input))),
      ),
      ServerRpcs.toLayerHandler("runs.heartbeat", (input) =>
        requireMachine(input.machine).pipe(
          Effect.andThen(runs.heartbeat(input)),
        ),
      ),
      ServerRpcs.toLayerHandler("runs.progress", (input) =>
        requireMachine(input.machine).pipe(
          Effect.andThen(runs.progress(input)),
        ),
      ),
      ServerRpcs.toLayerHandler("runs.finish", (input) =>
        requireMachine(input.machine).pipe(Effect.andThen(runs.finish(input))),
      ),
      ServerRpcs.toLayerHandler("runs.queue", (input) =>
        Effect.gen(function* () {
          const caller = yield* requireScope(...editors);

          if (
            !Predicate.isTagged(input.fired, "ByHand") ||
            input.fired.by !== byHandFrom[caller.scope]
          )
            return yield* new Unauthorized({
              message: `A ${caller.scope} token can only queue a by-hand run of its own`,
            });

          return yield* runs.queue(input);
        }),
      ),
      ServerRpcs.toLayerHandler("runs.cancel", (input) =>
        requireScope(...editors).pipe(Effect.andThen(runs.cancel(input))),
      ),
      ServerRpcs.toLayerHandler("runs.park", (input) =>
        requireScope(...editors).pipe(Effect.andThen(runs.park(input))),
      ),
      ServerRpcs.toLayerHandler("runs.unpark", (input) =>
        requireScope(...editors).pipe(Effect.andThen(runs.unpark(input))),
      ),
      ServerRpcs.toLayerHandler("runs.emit", (input) =>
        requireScope("worker", "plugin", "cli").pipe(
          Effect.andThen(runs.emit(input)),
        ),
      ),
    );
  }),
);
