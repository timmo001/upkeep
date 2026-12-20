/**
 * The Held service's RPC handlers: each tag checks the caller's scope, then
 * calls the service. Answers must come from the surface the token belongs to
 * (the Inbox answers only through S11, in process), so an answer can't be
 * credited to a place it didn't come from.
 */
import { Service } from "@upkeep/api/held/Service";
import { Unauthorized } from "@upkeep/api/infra/Schema";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireScope } from "../tokens/scope.ts";

const writers = ["worker", "plugin", "cli"] as const;

const answerSource = {
  dashboard: "dashboard",
  cli: "cli",
  plugin: "session",
} as const;

const hold = ServerRpcs.toLayerHandler(
  "held.hold",
  Effect.gen(function* () {
    const held = yield* Service;

    return (input) =>
      requireScope(...writers).pipe(Effect.andThen(held.hold(input)));
  }),
);

const get = ServerRpcs.toLayerHandler(
  "held.get",
  Effect.gen(function* () {
    const held = yield* Service;

    return (input) => held.get(input);
  }),
);

const list = ServerRpcs.toLayerHandler(
  "held.list",
  Effect.gen(function* () {
    const held = yield* Service;

    return (input) => held.list(input);
  }),
);

const answer = ServerRpcs.toLayerHandler(
  "held.answer",
  Effect.gen(function* () {
    const held = yield* Service;

    return Effect.fn("Held.handlers.answer")(function* (input) {
      const caller = yield* requireScope("dashboard", "cli", "plugin");

      if (
        caller.scope === "worker" ||
        answerSource[caller.scope] !== input.from
      )
        return yield* new Unauthorized({
          message: `A ${caller.scope} token can't answer as ${input.from}`,
        });

      return yield* held.answer(input);
    });
  }),
);

const withdraw = ServerRpcs.toLayerHandler(
  "held.withdraw",
  Effect.gen(function* () {
    const held = yield* Service;

    return Effect.fn("Held.handlers.withdraw")(function* (input) {
      const caller = yield* requireScope("dashboard", ...writers);

      // His Dismiss is only for an item with nothing to choose; one with
      // choices is answered, so it can't be waved away
      if (caller.scope !== "dashboard") return yield* held.withdraw(input);

      const item = yield* held.get({ held: input.held });

      if (item.choices.length > 0)
        return yield* new Unauthorized({
          message: "An item with choices is answered, not dismissed",
        });

      return yield* held.withdraw({ held: input.held, by: "him" });
    });
  }),
);

const detail = ServerRpcs.toLayerHandler(
  "held.detail",
  Effect.gen(function* () {
    const held = yield* Service;

    return (input) => held.detail(input);
  }),
);

const inboxPayload = ServerRpcs.toLayerHandler(
  "held.inboxPayload",
  Effect.gen(function* () {
    const held = yield* Service;

    return (input) => held.inboxPayload(input);
  }),
);

const markSent = ServerRpcs.toLayerHandler(
  "held.markSent",
  Effect.gen(function* () {
    const held = yield* Service;

    return (input) =>
      requireScope(...writers).pipe(Effect.andThen(held.markSent(input)));
  }),
);

const changes = ServerRpcs.toLayerHandler(
  "held.changes",
  Effect.gen(function* () {
    const held = yield* Service;

    return () => held.changes();
  }),
);

export const layer = Layer.mergeAll(
  hold,
  get,
  list,
  answer,
  withdraw,
  detail,
  inboxPayload,
  markSent,
  changes,
);
