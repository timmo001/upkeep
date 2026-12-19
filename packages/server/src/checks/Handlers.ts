/**
 * The Checks tags' handlers on the server's one RPC group. Reporting a check
 * (`start`, `finish`) is for the worker, plugin and CLI; reading is for every
 * scope. Integrator merges this layer into the RPC route.
 */
import { Service } from "@upkeep/api/checks/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

const reporters = ["worker", "plugin", "cli"] as const;

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "checks.start",
    Effect.gen(function* () {
      const checks = yield* Service;

      return (payload) =>
        requireScope(...reporters).pipe(Effect.andThen(checks.start(payload)));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "checks.finish",
    Effect.gen(function* () {
      const checks = yield* Service;

      return (payload) =>
        requireScope(...reporters).pipe(Effect.andThen(checks.finish(payload)));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "checks.fresh",
    Effect.gen(function* () {
      const checks = yield* Service;

      return (payload) => checks.fresh(payload);
    }),
  ),
  ServerRpcs.toLayerHandler(
    "checks.list",
    Effect.gen(function* () {
      const checks = yield* Service;

      return (payload) => checks.list(payload);
    }),
  ),
  ServerRpcs.toLayerHandler(
    "checks.changes",
    Effect.gen(function* () {
      const checks = yield* Service;

      return () => checks.changes();
    }),
  ),
);
