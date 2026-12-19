/**
 * The Sessions tags' handlers on the server's one RPC group. Reads and the
 * streams are open to any authenticated caller; starting, linking,
 * compacting and freshening are for the dashboard, CLI and plugin; starting
 * and ending are theirs too, and a worker's for an agent step (it starts a
 * session on its own machine for a run whose lease it holds, and ends only a
 * session of a run it started there); waking is theirs and a worker's (it
 * wakes the coordinator of a session it saw cut off); `say` is his own
 * message, so the dashboard and CLI only; and a worker reports only on its own
 * machine's sessions.
 */
import { Unauthorized } from "@upkeep/api/infra/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import type { SessionRef, StartSpec } from "@upkeep/api/sessions/Schema";
import { Service } from "@upkeep/api/sessions/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireMachine, requireScope } from "../tokens/scope.ts";

const editors = ["dashboard", "cli", "plugin"] as const;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const sessions = yield* Service;
    const runs = yield* Runs;

    const refuse = (message: string) => new Unauthorized({ message });

    /** An agent step's start: its own machine, a run it holds, never a coordinator. */
    const requireStart = Effect.fnUntraced(function* (spec: StartSpec) {
      const caller = yield* requireScope(...editors, "worker");

      if (caller.scope !== "worker") return;

      if (spec.machine === undefined || spec.run === undefined)
        return yield* refuse(
          "A worker starts a session only for a run, on its own machine",
        );

      yield* requireMachine(spec.machine);

      if (spec.role === "coordinator")
        return yield* refuse("A worker can't start a coordinator session");

      const run = yield* runs
        .get({ run: spec.run })
        .pipe(
          Effect.catchTag("RunNotFound", () =>
            Effect.fail(refuse(`Run ${spec.run} isn't there to start one for`)),
          ),
        );

      if (run.lease?.machine !== caller.machine)
        return yield* refuse(
          `This machine doesn't hold the lease on ${run.id}`,
        );
    });

    /** An agent step's end: a session on its own machine that a run started. */
    const requireEnd = Effect.fnUntraced(function* (input: SessionRef) {
      const caller = yield* requireScope(...editors, "worker");

      if (caller.scope !== "worker") return;

      const session = yield* sessions.get({ session: input.session });

      yield* requireMachine(session.machine);

      if (session.owner.run === undefined)
        return yield* refuse("A worker ends only a session a run started");
    });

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
        requireStart(input).pipe(Effect.andThen(sessions.start(input))),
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
        requireEnd(input).pipe(Effect.andThen(sessions.end(input))),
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
