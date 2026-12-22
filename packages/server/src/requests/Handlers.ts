/**
 * The requests tags' handlers. A light user sends and reads their own thread
 * and starts it from scratch; the dashboard and CLI share the user's thread,
 * may read any, and pick from Home Assistant; only an agent replies.
 */
import { Unauthorized } from "@upkeep/api/infra/Schema";
import { Service } from "@upkeep/api/requests/Service";
import type { Thread } from "@upkeep/api/requests/Schema";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer, Stream } from "effect";
import { requireScope } from "../tokens/scope.ts";

/** Who may send and read requests, here and on the plain HTTP routes. */
export const askers = ["light", "dashboard", "cli"] as const;

/** A caller who may read the thread: a light one only its own. */
const reader = (input: Thread) =>
  requireScope(...askers).pipe(
    Effect.flatMap((caller) =>
      caller.scope === "light" &&
      input.thread !== undefined &&
      input.thread !== caller.token
        ? Effect.fail(
            new Unauthorized({
              message: "A light token reads only its own thread",
            }),
          )
        : Effect.void,
    ),
  );

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "requests.list",
    Effect.map(
      Effect.service(Service),
      (requests) => (input) =>
        reader(input).pipe(Effect.andThen(requests.list(input))),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "requests.changes",
    Effect.map(
      Effect.service(Service),
      (requests) => (input) =>
        Stream.unwrap(reader(input).pipe(Effect.as(requests.changes(input)))),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "requests.send",
    Effect.map(
      Effect.service(Service),
      (requests) => (input) =>
        requireScope(...askers).pipe(Effect.andThen(requests.send(input))),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "requests.reply",
    Effect.map(
      Effect.service(Service),
      (requests) => (input) =>
        requireScope("plugin").pipe(Effect.andThen(requests.reply(input))),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "requests.fresh",
    Effect.map(
      Effect.service(Service),
      (requests) => () =>
        requireScope(...askers).pipe(Effect.andThen(requests.fresh())),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "requests.home",
    Effect.map(
      Effect.service(Service),
      (requests) => () =>
        requireScope("dashboard", "cli").pipe(Effect.andThen(requests.home())),
    ),
  ),
);
