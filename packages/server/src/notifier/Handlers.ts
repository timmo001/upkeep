/**
 * The Notifier tags' handlers on the server's one RPC group: each checks the
 * caller's scope, then calls the service. The VAPID key is readable by every
 * scope, and the subscription and computer lists by every full one;
 * subscribing is the dashboard's (and the Android app's, which holds a
 * dashboard or light token); choosing a computer's pop-ups is the dashboard's;
 * sending is for the dashboard, CLI, plugin and workers.
 */
import { Service } from "@upkeep/api/notifier/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

const anyScope = ["dashboard", "cli", "plugin", "worker"] as const;

/** A page of its own with pushes: the dashboard, or a light user's. */
const pages = ["dashboard", "light"] as const;

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "notifier.notify",
    Effect.gen(function* () {
      const notifier = yield* Service;

      return (input) =>
        requireScope("dashboard", "cli", "plugin", "worker").pipe(
          Effect.andThen(() => notifier.notify(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "notifier.subscribe",
    Effect.gen(function* () {
      const notifier = yield* Service;

      return (input) =>
        requireScope(...pages).pipe(
          Effect.andThen(() => notifier.subscribe(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "notifier.unsubscribe",
    Effect.gen(function* () {
      const notifier = yield* Service;

      return (input) =>
        requireScope(...pages).pipe(
          Effect.andThen(() => notifier.unsubscribe(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "notifier.subscriptions",
    Effect.gen(function* () {
      const notifier = yield* Service;

      return () =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => notifier.subscriptions()),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "notifier.setCategories",
    Effect.gen(function* () {
      const notifier = yield* Service;

      return (input) =>
        requireScope("dashboard").pipe(
          Effect.andThen(() => notifier.setCategories(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "notifier.computers",
    Effect.gen(function* () {
      const notifier = yield* Service;

      return () =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => notifier.computers()),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "notifier.setComputer",
    Effect.gen(function* () {
      const notifier = yield* Service;

      return (input) =>
        requireScope("dashboard").pipe(
          Effect.andThen(() => notifier.setComputer(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "notifier.publicKey",
    Effect.gen(function* () {
      const notifier = yield* Service;

      return () =>
        requireScope(...anyScope, "light").pipe(
          Effect.andThen(() => notifier.publicKey()),
        );
    }),
  ),
);
