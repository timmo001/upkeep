/**
 * The Machines tags' handlers on the server's one RPC group. Reading is for
 * every scope; `hello` is the worker's own, made on its channel; changing a
 * machine's placement or forgetting it is for the dashboard and CLI; placing
 * is also for the plugin. The integrator merges this layer into the channel's
 * handlers and the RPC route.
 */
import { Service } from "@upkeep/api/machines/Service";
import type { Hello } from "@upkeep/api/machines/Schema";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

/** The `machines.hello` handler, on its own so a test group can serve it too. */
export const hello = Effect.gen(function* () {
  const machines = yield* Service;

  return (payload: Hello) =>
    requireScope("worker").pipe(Effect.andThen(machines.hello(payload)));
});

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "machines.list",
    Effect.gen(function* () {
      const machines = yield* Service;

      return () => machines.list();
    }),
  ),
  ServerRpcs.toLayerHandler(
    "machines.get",
    Effect.gen(function* () {
      const machines = yield* Service;

      return (payload) => machines.get(payload);
    }),
  ),
  ServerRpcs.toLayerHandler("machines.hello", hello),
  ServerRpcs.toLayerHandler(
    "machines.setPlacement",
    Effect.gen(function* () {
      const machines = yield* Service;

      return (payload) =>
        requireScope("dashboard", "cli").pipe(
          Effect.andThen(machines.setPlacement(payload)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "machines.place",
    Effect.gen(function* () {
      const machines = yield* Service;

      return (payload) =>
        requireScope("dashboard", "cli", "plugin").pipe(
          Effect.andThen(machines.place(payload)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "machines.forget",
    Effect.gen(function* () {
      const machines = yield* Service;

      return (payload) =>
        requireScope("dashboard", "cli").pipe(
          Effect.andThen(machines.forget(payload)),
        );
    }),
  ),
);
