/**
 * The Notifier tags' handlers on the server's one RPC group: each checks the
 * caller's scope, then calls the service. The VAPID key and the subscription
 * list are readable by every scope; subscribing is the dashboard's (and the
 * Android app's, which holds a dashboard token); sending is for the
 * dashboard, CLI, plugin and workers.
 */
import { Service } from "@upkeep/api/notifier/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

const anyScope = ["dashboard", "cli", "plugin", "worker"] as const;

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
        requireScope("dashboard").pipe(
          Effect.andThen(() => notifier.subscribe(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "notifier.unsubscribe",
    Effect.gen(function* () {
      const notifier = yield* Service;

      return (input) =>
        requireScope("dashboard").pipe(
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
    "notifier.publicKey",
    Effect.gen(function* () {
      const notifier = yield* Service;

      return () =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => notifier.publicKey()),
        );
    }),
  ),
);
