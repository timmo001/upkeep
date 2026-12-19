/**
 * The Sessions tags' handlers on the server's one RPC group. Reads and the
 * streams are open to any authenticated caller; starting, linking,
 * compacting, freshening and ending are for the dashboard, CLI and plugin;
 * waking is theirs and a worker's (it wakes the coordinator of a session it
 * saw cut off); `say` is his own message, so the dashboard and CLI only; and
 * a worker reports only on its own machine's sessions.
 */
import { Service } from "@upkeep/api/sessions/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireMachine, requireScope } from "../tokens/scope.ts";

const editors = ["dashboard", "cli", "plugin"] as const;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const sessions = yield* Service;

    return Layer.mergeAll(
      ServerRpcs.toLayerHandler("sessions.get", (input) => sessions.get(input)),
      ServerRpcs.toLayerHandler("sessions.list", (input) =>
        sessions.list(input),
      ),
      ServerRpcs.toLayerHandler("sessions.ownerOf", (input) =>
        sessions.ownerOf(input),
      ),
      ServerRpcs.toLayerHandler("sessions.transcript", (input) =>
        sessions.transcript(input),
      ),
      ServerRpcs.toLayerHandler("sessions.follow", (input) =>
        sessions.follow(input),
      ),
      ServerRpcs.toLayerHandler("sessions.search", (input) =>
        sessions.search(input),
      ),
      ServerRpcs.toLayerHandler("sessions.changes", () => sessions.changes()),
      ServerRpcs.toLayerHandler("sessions.start", (input) =>
        requireScope(...editors).pipe(Effect.andThen(sessions.start(input))),
      ),
      ServerRpcs.toLayerHandler("sessions.link", (input) =>
        requireScope(...editors).pipe(Effect.andThen(sessions.link(input))),
      ),
      ServerRpcs.toLayerHandler("sessions.wake", (input) =>
        requireScope(...editors, "worker").pipe(
          Effect.andThen(sessions.wake(input)),
        ),
      ),
      ServerRpcs.toLayerHandler("sessions.compact", (input) =>
        requireScope(...editors).pipe(Effect.andThen(sessions.compact(input))),
      ),
      ServerRpcs.toLayerHandler("sessions.fresh", (input) =>
        requireScope(...editors).pipe(Effect.andThen(sessions.fresh(input))),
      ),
      ServerRpcs.toLayerHandler("sessions.end", (input) =>
        requireScope(...editors).pipe(Effect.andThen(sessions.end(input))),
      ),
      ServerRpcs.toLayerHandler("sessions.say", (input) =>
        requireScope("dashboard", "cli").pipe(
          Effect.andThen(sessions.say(input)),
        ),
      ),
      ServerRpcs.toLayerHandler("sessions.observe", (input) =>
        Effect.gen(function* () {
          yield* requireScope("worker");

          const session = yield* sessions.get({ session: input.session });

          yield* requireMachine(session.machine);

          return yield* sessions.observe(input);
        }),
      ),
    );
  }),
);
