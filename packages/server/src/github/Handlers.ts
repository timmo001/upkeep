/**
 * The GitHub tags' handlers on the server's one RPC group: each checks the
 * caller's scope, then calls the service. Reading is open to every scope, and
 * so is refreshing Attention, which the `activity` step does for the
 * coordinators it logged for; replaying events is the CLI's (the trial kit),
 * a worker's and the plugin's;
 * tokens are for workers and the CLI; Shepherd's records are written by
 * workers (its step), the dashboard, the CLI and the plugin, and handed over
 * or taken away by whoever asks.
 */
import { Service } from "@upkeep/api/github/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer, Stream } from "effect";
import { requireScope } from "../tokens/scope.ts";

const anyScope = ["dashboard", "cli", "plugin", "worker"] as const;
const askers = ["dashboard", "cli", "plugin", "worker"] as const;
const recorders = ["worker", "dashboard", "cli", "plugin"] as const;
const replayers = ["cli", "worker", "plugin"] as const;

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "github.ingest",
    Effect.gen(function* () {
      const github = yield* Service;

      return (input) =>
        requireScope(...replayers).pipe(
          Effect.andThen(() => github.ingest(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "github.events",
    Effect.gen(function* () {
      const github = yield* Service;

      return (input) =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => github.events(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "github.token",
    Effect.gen(function* () {
      const github = yield* Service;

      return (input) =>
        requireScope("worker", "cli").pipe(
          Effect.andThen(() => github.token(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "github.coAuthor",
    Effect.gen(function* () {
      const github = yield* Service;

      return () =>
        requireScope("worker", "cli").pipe(
          Effect.andThen(() => github.coAuthor()),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "github.attention",
    Effect.gen(function* () {
      const github = yield* Service;

      return (input) =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => github.attention(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "github.refreshAttention",
    Effect.gen(function* () {
      const github = yield* Service;

      return (input) =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => github.refreshAttention(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "github.attentionChanges",
    Effect.gen(function* () {
      const github = yield* Service;

      return (input) =>
        Stream.unwrap(
          requireScope(...anyScope).pipe(
            Effect.map(() => github.attentionChanges(input)),
          ),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "github.shepherdList",
    Effect.gen(function* () {
      const github = yield* Service;

      return (input) =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => github.shepherdList(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "github.shepherdAdd",
    Effect.gen(function* () {
      const github = yield* Service;

      return (input) =>
        requireScope(...askers).pipe(
          Effect.andThen(() => github.shepherdAdd(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "github.shepherdUpdate",
    Effect.gen(function* () {
      const github = yield* Service;

      return (input) =>
        requireScope(...recorders).pipe(
          Effect.andThen(() => github.shepherdUpdate(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "github.shepherdStop",
    Effect.gen(function* () {
      const github = yield* Service;

      return (input) =>
        requireScope(...askers).pipe(
          Effect.andThen(() => github.shepherdStop(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "github.shepherdRemove",
    Effect.gen(function* () {
      const github = yield* Service;

      return (input) =>
        requireScope(...recorders).pipe(
          Effect.andThen(() => github.shepherdRemove(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "github.shepherdRecord",
    Effect.gen(function* () {
      const github = yield* Service;

      return (input) =>
        requireScope(...recorders).pipe(
          Effect.andThen(() => github.shepherdRecord(input)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "github.shepherdEvents",
    Effect.gen(function* () {
      const github = yield* Service;

      return (input) =>
        requireScope(...anyScope).pipe(
          Effect.andThen(() => github.shepherdEvents(input)),
        );
    }),
  ),
);
