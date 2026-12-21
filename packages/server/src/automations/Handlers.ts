/**
 * The Automations tags' handlers on the server's one RPC group. Reading
 * (`list`, `get`, `validate`, the step state) is for every scope; reloading,
 * the switch and Try it for the dashboard, CLI, plugin and workers; saving a
 * definition for the dashboard, CLI and workers; and a step's state is written
 * by workers, and by the CLI for the import. The integrator merges this layer
 * into the RPC route.
 */
import { Service } from "@upkeep/api/automations/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

const controllers = ["dashboard", "cli", "plugin", "worker"] as const;
const editors = ["dashboard", "cli", "worker"] as const;
const stateWriters = ["worker", "cli"] as const;

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "automations.list",
    Effect.gen(function* () {
      const automations = yield* Service;

      return (payload) => automations.list(payload);
    }),
  ),
  ServerRpcs.toLayerHandler(
    "automations.get",
    Effect.gen(function* () {
      const automations = yield* Service;

      return (payload) => automations.get(payload);
    }),
  ),
  ServerRpcs.toLayerHandler(
    "automations.validate",
    Effect.gen(function* () {
      const automations = yield* Service;

      return (payload) => automations.validate(payload);
    }),
  ),
  ServerRpcs.toLayerHandler(
    "automations.state",
    Effect.gen(function* () {
      const automations = yield* Service;

      return (payload) => automations.state(payload);
    }),
  ),
  ServerRpcs.toLayerHandler(
    "automations.states",
    Effect.gen(function* () {
      const automations = yield* Service;

      return (payload) => automations.states(payload);
    }),
  ),
  ServerRpcs.toLayerHandler(
    "automations.reload",
    Effect.gen(function* () {
      const automations = yield* Service;

      return () =>
        requireScope(...controllers).pipe(Effect.andThen(automations.reload()));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "automations.setEnabled",
    Effect.gen(function* () {
      const automations = yield* Service;

      return (payload) =>
        requireScope(...controllers).pipe(
          Effect.andThen(automations.setEnabled(payload)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "automations.tryIt",
    Effect.gen(function* () {
      const automations = yield* Service;

      return (payload) =>
        requireScope(...controllers).pipe(
          Effect.andThen(automations.tryIt(payload)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "automations.save",
    Effect.gen(function* () {
      const automations = yield* Service;

      return (payload) =>
        requireScope(...editors).pipe(
          Effect.andThen(automations.save(payload)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "automations.setState",
    Effect.gen(function* () {
      const automations = yield* Service;

      return (payload) =>
        requireScope(...stateWriters).pipe(
          Effect.andThen(automations.setState(payload)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "automations.clearState",
    Effect.gen(function* () {
      const automations = yield* Service;

      return (payload) =>
        requireScope(...stateWriters).pipe(
          Effect.andThen(automations.clearState(payload)),
        );
    }),
  ),
);
