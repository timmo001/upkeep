/**
 * The Machines tags' handlers on the server's one RPC group. Reading is for
 * every scope; `hello` and `reportLoad` are the worker's own, made on its
 * channel; placing and
 * changing a machine's placement or name is for the dashboard, CLI, plugin and
 * workers, and forgetting it for those but the plugin. The integrator merges
 * this layer into the channel's handlers and the RPC route.
 */
import { Service } from "@upkeep/api/machines/Service";
import type { Hello, MachineLoad } from "@upkeep/api/machines/Schema";
import { Unauthorized } from "@upkeep/api/infra/Schema";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer, Option } from "effect";
import { requireScope } from "../tokens/scope.ts";
import { CurrentConnection } from "./Connections.ts";

const operatorsAndAgents = ["dashboard", "cli", "plugin", "worker"] as const;

/**
 * The `machines.hello` handler, on its own so a test group can serve it too.
 * A hello made over plain HTTP has no channel connection to make usable, so
 * it's refused.
 */
export const hello = Effect.gen(function* () {
  const machines = yield* Service;

  return (payload: Hello) =>
    Effect.gen(function* () {
      yield* requireScope("worker");

      const connection = yield* Effect.serviceOption(CurrentConnection);

      if (Option.isNone(connection))
        return yield* new Unauthorized({
          message: "A hello is only accepted on the worker channel",
        });

      return yield* machines.hello(payload);
    });
});

/** The `machines.reportLoad` handler, on its own for the same reason. */
export const reportLoad = Effect.gen(function* () {
  const machines = yield* Service;

  return (payload: MachineLoad) =>
    Effect.gen(function* () {
      yield* requireScope("worker");

      const connection = yield* Effect.serviceOption(CurrentConnection);

      if (Option.isNone(connection))
        return yield* new Unauthorized({
          message: "A load report is only accepted on the worker channel",
        });

      yield* machines.reportLoad(payload);
    });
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
        requireScope(...operatorsAndAgents).pipe(
          Effect.andThen(machines.setPlacement(payload)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "machines.setName",
    Effect.gen(function* () {
      const machines = yield* Service;

      return (payload) =>
        requireScope(...operatorsAndAgents).pipe(
          Effect.andThen(machines.setName(payload)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "machines.place",
    Effect.gen(function* () {
      const machines = yield* Service;

      return (payload) =>
        requireScope("dashboard", "cli", "plugin", "worker").pipe(
          Effect.andThen(machines.place(payload)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler("machines.reportLoad", reportLoad),
  ServerRpcs.toLayerHandler(
    "machines.changes",
    Effect.gen(function* () {
      const machines = yield* Service;

      return () => machines.changes();
    }),
  ),
  ServerRpcs.toLayerHandler(
    "machines.forget",
    Effect.gen(function* () {
      const machines = yield* Service;

      return (payload) =>
        requireScope("dashboard", "cli", "worker").pipe(
          Effect.andThen(machines.forget(payload)),
        );
    }),
  ),
);
