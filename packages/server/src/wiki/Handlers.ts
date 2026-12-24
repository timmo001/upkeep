/**
 * The Wiki RPC handlers: each tag checks the caller's scope, then calls the
 * service. Reading is open to every scope; proposing, relying, stamping,
 * landing and reindexing to the worker, plugin and CLI (agents, and the
 * `wiki-filing` step, which lands), and approving or rejecting a held change
 * to the dashboard, CLI, plugin and worker. An agent's approval or rejection
 * names its session and is recorded as its own.
 */
import { ServerRpcs } from "@upkeep/api/server";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import type { ProposalRef } from "@upkeep/api/wiki/Schema";
import { Service } from "@upkeep/api/wiki/Service";
import { Effect, Layer } from "effect";
import { decider } from "../sessions/speaker.ts";
import { requireScope } from "../tokens/scope.ts";

const anyScope = ["dashboard", "cli", "plugin", "worker"] as const;
const agents = ["worker", "plugin", "cli"] as const;

/** The input of an approval or rejection, saying which agent's it is when one made it. */
const reviewed = Effect.fnUntraced(function* (
  sessions: Sessions["Service"],
  { session, decidedBy: _given, ...input }: ProposalRef,
) {
  const caller = yield* requireScope(...anyScope);
  const by = yield* decider(sessions, caller, session);

  return by === undefined ? input : { ...input, decidedBy: by };
});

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
        requireScope(...agents).pipe(Effect.andThen(() => wiki.land(input)));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.reindex",
    Effect.gen(function* () {
      const wiki = yield* Service;

      return () =>
        requireScope(...agents).pipe(Effect.andThen(() => wiki.reindex()));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.approve",
    Effect.gen(function* () {
      const wiki = yield* Service;
      const sessions = yield* Sessions;

      return (input) =>
        reviewed(sessions, input).pipe(Effect.flatMap(wiki.approve));
    }),
  ),
  ServerRpcs.toLayerHandler(
    "wiki.reject",
    Effect.gen(function* () {
      const wiki = yield* Service;
      const sessions = yield* Sessions;

      return (input) =>
        reviewed(sessions, input).pipe(Effect.flatMap(wiki.reject));
    }),
  ),
);
