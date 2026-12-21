/**
 * The Wiki RPC handlers: each tag checks the caller's scope, then calls the
 * service. Reading is open to every scope; proposing, relying and stamping to
 * the worker, plugin and CLI (agents), landing and reindexing to the worker
 * and CLI (the `wiki-filing` step lands), and approving or rejecting a held
 * decision change to the dashboard, CLI and worker. Approving still needs his answer
 * on the held item, which the service checks.
 */
import { ServerRpcs } from "@upkeep/api/server";
import { Service } from "@upkeep/api/wiki/Service";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

const anyScope = ["dashboard", "cli", "plugin", "worker"] as const;
const agents = ["worker", "plugin", "cli"] as const;
const filing = ["worker", "cli"] as const;
const review = ["dashboard", "cli", "worker"] as const;

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "wiki.index",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return () =>
        requireScope(...anyScope).pipe(Effect.andThen(() => wiki.index()));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.page",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return (input) =>
        requireScope(...anyScope).pipe(Effect.andThen(() => wiki.page(input)));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.search",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return (input) =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => wiki.search(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.brief",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return (input) =>
        requireScope(...anyScope).pipe(Effect.andThen(() => wiki.brief(input)));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.proposals",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return () =>
        requireScope(...anyScope).pipe(Effect.andThen(() => wiki.proposals()));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.notices",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return (input) =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => wiki.notices(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.propose",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return (input) =>
        requireScope(...agents).pipe(Effect.andThen(() => wiki.propose(input)));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.saveState",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return (input) =>
        requireScope(...agents).pipe(
          Effect.andThen(() => wiki.saveState(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.rely",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return (input) =>
        requireScope(...agents).pipe(Effect.andThen(() => wiki.rely(input)));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.stamp",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return (input) =>
        requireScope(...agents).pipe(Effect.andThen(() => wiki.stamp(input)));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.land",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return (input) =>
        requireScope(...filing).pipe(Effect.andThen(() => wiki.land(input)));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.reindex",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return () =>
        requireScope(...filing).pipe(Effect.andThen(() => wiki.reindex()));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.approve",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return (input) =>
        requireScope(...review).pipe(Effect.andThen(() => wiki.approve(input)));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.reject",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return (input) =>
        requireScope(...review).pipe(Effect.andThen(() => wiki.reject(input)));
    }),
  ),
);
