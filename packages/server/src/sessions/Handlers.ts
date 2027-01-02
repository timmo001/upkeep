/**
 * The Sessions tags' handlers on the server's one RPC group. Reads and the
 * streams are open to any authenticated caller; starting, linking,
 * compacting, interrupting and freshening are for the dashboard, CLI, plugin
 * and workers; a worker's start and end are held to an agent step (it starts a
 * session on its own machine for a run whose lease it holds, owned by that
 * run's coordinator, and ends only a session of a run it still holds the lease
 * on); waking is every one of theirs (a worker wakes the coordinator of a
 * session it saw cut off); listing a machine's models, switching a session's
 * and `say` are theirs too. An agent's `say` tells the session which agent it
 * is, and an agent can't run a command, which couldn't say; and a worker
 * reports only on its own machine's sessions.
 */
import { Unauthorized } from "@upkeep/api/infra/Schema";
import type { MachineId, RunId } from "@upkeep/api/ids";
import { Service as Runs } from "@upkeep/api/runs/Service";
import type { Link, SessionRef, StartSpec } from "@upkeep/api/sessions/Schema";
import { Service } from "@upkeep/api/sessions/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { DateTime, Effect, Layer, Option } from "effect";
import { claiming, Files } from "../requests/Files.ts";
import { threadFor } from "../requests/thread.ts";
import { requireMachine, requireScope } from "../tokens/scope.ts";
import { decider, ender } from "./speaker.ts";

const editors = ["dashboard", "cli", "plugin", "worker"] as const;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const sessions = yield* Service;
    const runs = yield* Runs;
    const files = yield* Files;
    const provideFiles = Effect.provideService(Files, files);

    const refuse = (message: string) => new Unauthorized({ message });

    /** The run, once this machine's lease on it is shown to be held and not yet lapsed. */
    const requireLease = Effect.fnUntraced(function* (
      id: RunId,
      machine: MachineId | undefined,
      gone: string,
    ) {
      const run = yield* runs
        .get({ run: id })
        .pipe(Effect.catchTag("RunNotFound", () => Effect.fail(refuse(gone))));

      const lease = run.lease;

      if (lease === undefined || lease.machine !== machine)
        return yield* refuse(
          `This machine doesn't hold the lease on ${run.id}`,
        );

      if (DateTime.isLessThan(lease.until, yield* DateTime.now))
        return yield* refuse(`The lease on ${run.id} lapsed`);
    });

    /** An agent step's start: its own machine, a run it holds, never a coordinator, and owned by the run's coordinator. */
    const requireStart = Effect.fnUntraced(function* (spec: StartSpec) {
      const caller = yield* requireScope(...editors);

      if (caller.scope !== "worker") return;

      if (spec.machine === undefined || spec.run === undefined)
        return yield* refuse(
          "A worker starts a session only for a run, on its own machine",
        );

      yield* requireMachine(spec.machine);

      if (spec.role === "coordinator")
        return yield* refuse("A worker can't start a coordinator session");

      if (spec.parent !== undefined || spec.work !== undefined)
        return yield* refuse(
          "A worker's session belongs to its run's coordinator, so it can't name a parent or work",
        );

      yield* requireLease(
        spec.run,
        caller.machine,
        `Run ${spec.run} isn't there to start one for`,
      );
    });

    /** An agent's link: plugin and cli tokens never link a coordinator row, since real ones come from the server or worker. */
    const requireLink = Effect.fnUntraced(function* (input: Link) {
      const caller = yield* requireScope(...editors);

      if (
        input.role === "coordinator" &&
        (caller.scope === "plugin" || caller.scope === "cli")
      )
        return yield* refuse(
          `A ${caller.scope} token can't link a coordinator session`,
        );
    });

    /** An agent step's end: a session on its own machine, of a run whose lease it still holds. */
    const requireEnd = Effect.fnUntraced(function* (input: SessionRef) {
      const caller = yield* requireScope(...editors);

      if (caller.scope !== "worker") return caller;

      const session = yield* sessions.get({ session: input.session });

      yield* requireMachine(session.machine);

      if (session.owner.run === undefined)
        return yield* refuse("A worker ends only a session a run started");

      yield* requireLease(
        session.owner.run,
        caller.machine,
        `Run ${session.owner.run} isn't there to end a session of`,
      );

      return caller;
    });

    return Layer.mergeAll(
      ServerRpcs.toLayerHandler("sessions.get", (input) => sessions.get(input)),
      ServerRpcs.toLayerHandler("sessions.list", (input) =>
        sessions.list(input),
      ),
      ServerRpcs.toLayerHandler("sessions.ownerOf", (input) =>
        sessions.ownerOf(input),
      ),
      ServerRpcs.toLayerHandler("sessions.subagentModels", (input) =>
        sessions.subagentModels(input),
      ),
      ServerRpcs.toLayerHandler("sessions.transcript", (input) =>
        sessions.transcript(input),
      ),
      ServerRpcs.toLayerHandler("sessions.message", (input) =>
        sessions.message(input),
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
        requireLink(input).pipe(Effect.andThen(sessions.link(input))),
      ),
      ServerRpcs.toLayerHandler("sessions.wake", (input) =>
        requireScope(...editors).pipe(Effect.andThen(sessions.wake(input))),
      ),
      ServerRpcs.toLayerHandler("sessions.compact", (input) =>
        requireScope(...editors).pipe(Effect.andThen(sessions.compact(input))),
      ),
      ServerRpcs.toLayerHandler("sessions.fresh", (input) =>
        requireScope(...editors).pipe(Effect.andThen(sessions.fresh(input))),
      ),
      ServerRpcs.toLayerHandler(
        "sessions.end",
        ({ by, reason, session, leftRunning }) =>
          requireEnd({ session }).pipe(
            Effect.flatMap((caller) =>
              ender(sessions, caller, {
                ...(by !== undefined && { by }),
                ...(reason !== undefined && { reason }),
              }),
            ),
            Effect.flatMap((ended) =>
              sessions.end(
                {
                  session,
                  ...(leftRunning !== undefined && { leftRunning }),
                },
                ended,
              ),
            ),
          ),
      ),
      ServerRpcs.toLayerHandler("sessions.stopLeft", ({ by, ...input }) =>
        requireScope("dashboard", "cli", "plugin").pipe(
          Effect.flatMap((caller) =>
            ender(sessions, caller, {
              ...(by !== undefined && { by }),
              reason: input.reason,
            }),
          ),
          Effect.flatMap((who) => sessions.stopLeft(input, who)),
        ),
      ),
      ServerRpcs.toLayerHandler("sessions.interrupt", (input) =>
        requireScope(...editors).pipe(
          Effect.andThen(sessions.interrupt(input)),
        ),
      ),
      ServerRpcs.toLayerHandler("sessions.rename", (input) =>
        requireScope(...editors).pipe(Effect.andThen(sessions.rename(input))),
      ),
      ServerRpcs.toLayerHandler("sessions.focus", (input) =>
        requireScope(...editors).pipe(Effect.andThen(sessions.focus(input))),
      ),
      ServerRpcs.toLayerHandler("sessions.models", (input) =>
        requireScope(...editors).pipe(Effect.andThen(sessions.models(input))),
      ),
      ServerRpcs.toLayerHandler("sessions.setModel", (input) =>
        requireScope(...editors).pipe(Effect.andThen(sessions.setModel(input))),
      ),
      ServerRpcs.toLayerHandler("sessions.say", ({ by, ...input }) =>
        requireScope(...editors).pipe(
          Effect.flatMap((caller) =>
            Effect.gen(function* () {
              const agent = yield* decider(sessions, caller, by);

              yield* sessions
                .say(
                  agent === undefined
                    ? input
                    : {
                        ...input,
                        text: [
                          `From the agent ${agent.name} (session ${agent.session}), not from the user:`,
                          input.text,
                        ]
                          .filter((part) => part !== "")
                          .join("\n\n"),
                      },
                  caller.scope === "dashboard",
                )
                .pipe(
                  claiming(threadFor(caller), input.files, input.key),
                  provideFiles,
                );
            }),
          ),
        ),
      ),
      ServerRpcs.toLayerHandler("sessions.catalog", (input) =>
        requireScope(...editors).pipe(Effect.andThen(sessions.catalog(input))),
      ),
      // A command's only words are its arguments, which its template takes
      // apart, so it can't say which agent ran it: agents can't run one
      ServerRpcs.toLayerHandler("sessions.command", ({ by, ...input }) =>
        requireScope(...editors).pipe(
          Effect.tap((caller) =>
            decider(sessions, caller, by).pipe(
              Effect.flatMap((agent) =>
                agent === undefined
                  ? Effect.void
                  : Effect.fail(
                      refuse(
                        "An agent can't run a command: it would read as the user's. Send it with sessions.say",
                      ),
                    ),
              ),
            ),
          ),
          Effect.flatMap((caller) =>
            sessions
              .command(input, caller.scope === "dashboard")
              .pipe(
                claiming(threadFor(caller), input.files, input.key),
                provideFiles,
              ),
          ),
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
      ServerRpcs.toLayerHandler("sessions.failed", (input) =>
        Effect.gen(function* () {
          yield* requireScope("worker");

          // One whose start hasn't stored it yet has no machine to check, and
          // the service answers it once it has
          const session = yield* sessions
            .get({ session: input.session })
            .pipe(Effect.option);

          if (Option.isSome(session))
            yield* requireMachine(session.value.machine);

          return yield* sessions.failed(input);
        }),
      ),
      ServerRpcs.toLayerHandler("sessions.scriptStuck", (input) =>
        Effect.gen(function* () {
          yield* requireScope("worker");

          const session = yield* sessions.get({ session: input.session });

          yield* requireMachine(session.machine);

          return yield* sessions.scriptStuck(input);
        }),
      ),
      ServerRpcs.toLayerHandler("sessions.leftOvers", (input) =>
        Effect.gen(function* () {
          yield* requireScope("worker");
          yield* requireMachine(input.machine);

          return yield* sessions.leftOvers(input);
        }),
      ),
      ServerRpcs.toLayerHandler("sessions.nudgeFailed", (input) =>
        Effect.gen(function* () {
          yield* requireScope("worker");

          const session = yield* sessions.get({ session: input.session });

          yield* requireMachine(session.machine);

          return yield* sessions.nudgeFailed(input);
        }),
      ),
      ServerRpcs.toLayerHandler("sessions.recordMedia", (input) =>
        Effect.gen(function* () {
          const caller = yield* requireScope("worker");

          const session = yield* sessions.get({ session: input.session });

          yield* requireMachine(session.machine);

          return yield* sessions.recordMedia(input, caller.token);
        }),
      ),
    );
  }),
);
