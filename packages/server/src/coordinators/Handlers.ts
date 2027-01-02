/**
 * The Coordinators RPC handlers: each tag checks the caller's scope, then
 * calls the service. Reading is open to every scope; sending, replying and
 * the like, and changing a coordinator's record, to the dashboard, CLI, plugin
 * and workers (a worker's send is for its own coordinator only:
 * `messaging.ts`).
 */
import { ServerRpcs } from "@upkeep/api/server";
import { Service } from "@upkeep/api/coordinators/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import { Effect, Fiber, Layer, Stream } from "effect";
import { claiming, Files } from "../requests/Files.ts";
import { threadFor } from "../requests/thread.ts";
import { requireScope } from "../tokens/scope.ts";
import { guardSend } from "./messaging.ts";

const anyScope = ["dashboard", "cli", "plugin", "worker"] as const;
const messaging = ["dashboard", "cli", "plugin", "worker"] as const;
const records = ["dashboard", "cli", "plugin", "worker"] as const;

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "coordinators.list",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return () =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => coordinators.list()),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.get",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => coordinators.get(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.route",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => coordinators.route(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.messages",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => coordinators.messages(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.brief",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => coordinators.brief(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.status",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...messaging).pipe(
          Effect.andThen(() => coordinators.status(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.changes",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return () =>
        Stream.unwrap(
          requireScope(...anyScope).pipe(
            Effect.map(() => coordinators.changes()),
          ),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.send",
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const sessions = yield* Sessions.Service;

      return (input) =>
        requireScope(...messaging).pipe(
          Effect.tap((caller) => guardSend(caller, input, sessions)),
          Effect.andThen(() => coordinators.send(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.reply",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...messaging).pipe(
          Effect.andThen(() => coordinators.reply(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.accept",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...messaging).pipe(
          Effect.andThen(() => coordinators.accept(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.decline",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...messaging).pipe(
          Effect.andThen(() => coordinators.decline(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.markRead",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...messaging).pipe(
          Effect.andThen(() => coordinators.markRead(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.attachSession",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...messaging).pipe(
          Effect.andThen(() => coordinators.attachSession(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.freshSession",
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const files = yield* Files;
      const scope = yield* Effect.scope;

      return (input) =>
        requireScope(...messaging).pipe(
          Effect.flatMap((caller) =>
            coordinators.freshSession(input).pipe(
              claiming(threadFor(caller), input.files),
              Effect.provideService(Files, files),
              // The claim too runs to its end when the caller goes
              Effect.forkIn(scope),
              Effect.flatMap(Fiber.join),
            ),
          ),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.checkpoint",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...messaging).pipe(
          Effect.andThen(() => coordinators.checkpoint(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.sleep",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...messaging).pipe(
          Effect.andThen(() => coordinators.sleep(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.create",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...records).pipe(
          Effect.andThen(() => coordinators.create(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.update",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...records).pipe(
          Effect.andThen(() => coordinators.update(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "coordinators.retire",
    Effect.gen(function* () {
      const coordinators = yield* Service;

      return (input) =>
        requireScope(...records).pipe(
          Effect.andThen(() => coordinators.retire(input)),
        );
    }),
  ),
);
