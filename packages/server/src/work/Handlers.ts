/**
 * The Work service's RPC handlers, one per `work.*` tag, built from
 * `ServerRpcs`. Each refuses a scope that may not call it; the reads and
 * `changes` are open to any authenticated caller, bar `queue`, which names
 * Inbox threads and what Decisions holds, and `counts`, which is taken from it.
 */
import { CurrentCaller } from "@upkeep/api/auth";
import { Unauthorized } from "@upkeep/api/infra/Schema";
import { ServerRpcs } from "@upkeep/api/server";
import * as Sessions from "@upkeep/api/sessions/Service";
import type { UpdateWork } from "@upkeep/api/work/Schema";
import { type Editor, Service } from "@upkeep/api/work/Service";
import { Effect, Layer, Option, Stream } from "effect";
import { requireMachine, requireScope } from "../tokens/scope.ts";
import * as Counts from "./Counts.ts";
import * as Queue from "./Queue.ts";

const editors = ["dashboard", "cli", "plugin", "worker"] as const;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const work = yield* Service;
    const sessions = yield* Sessions.Service;
    const queue = yield* Queue.reader;
    const counts = yield* Counts.counter(queue, work.changes());

    /**
     * The user, or else the agent with the coordinator whose session it is.
     * Only the user, that work's coordinator and a session on the work write
     * its line.
     */
    const editorOf = Effect.fnUntraced(function* (input: UpdateWork) {
      const { scope } = yield* CurrentCaller;
      const { session } = input;

      if (session === undefined && (scope === "dashboard" || scope === "cli")) {
        return "user";
      }

      const found =
        session === undefined
          ? undefined
          : Option.getOrUndefined(
              yield* sessions.get({ session }).pipe(Effect.option),
            );

      const coordinator =
        found?.role === "coordinator" ? found.owner.coordinator : undefined;

      if (
        input.patch.status !== undefined &&
        found?.owner.work !== input.work &&
        coordinator !== (yield* work.get({ work: input.work })).coordinator
      ) {
        return yield* new Unauthorized({
          message:
            "Only the user, this work's coordinator or a session on this work writes its status",
        });
      }

      return { coordinator } satisfies Editor;
    });

    return Layer.mergeAll(
      ServerRpcs.toLayerHandler("work.queue", () =>
        requireScope("dashboard", "cli", "plugin").pipe(Effect.andThen(queue)),
      ),
      ServerRpcs.toLayerHandler("work.counts", ({ coordinator }) =>
        Stream.unwrap(
          requireScope("dashboard", "cli", "plugin").pipe(
            Effect.as(counts(coordinator)),
          ),
        ),
      ),
      ServerRpcs.toLayerHandler("work.projects", () => work.projects()),
      ServerRpcs.toLayerHandler("work.goals", (input) => work.goals(input)),
      ServerRpcs.toLayerHandler("work.get", (input) => work.get(input)),
      ServerRpcs.toLayerHandler("work.list", (input) => work.list(input)),
      ServerRpcs.toLayerHandler("work.claims", (input) => work.claims(input)),
      ServerRpcs.toLayerHandler("work.ownerOf", (input) => work.ownerOf(input)),
      ServerRpcs.toLayerHandler("work.search", (input) => work.search(input)),
      ServerRpcs.toLayerHandler("work.changes", () => work.changes()),
      ServerRpcs.toLayerHandler("work.createProject", (input) =>
        requireScope(...editors).pipe(
          Effect.andThen(work.createProject(input)),
        ),
      ),
      ServerRpcs.toLayerHandler("work.createGoal", (input) =>
        requireScope(...editors).pipe(Effect.andThen(work.createGoal(input))),
      ),
      ServerRpcs.toLayerHandler("work.create", (input) =>
        requireScope(...editors).pipe(Effect.andThen(work.create(input))),
      ),
      ServerRpcs.toLayerHandler("work.update", (input) =>
        requireScope(...editors).pipe(
          Effect.andThen(editorOf(input)),
          Effect.flatMap((editor) => work.update(input, editor)),
        ),
      ),
      ServerRpcs.toLayerHandler("work.advance", (input) =>
        requireScope(...editors).pipe(Effect.andThen(work.advance(input))),
      ),
      ServerRpcs.toLayerHandler("work.link", (input) =>
        requireScope(...editors).pipe(Effect.andThen(work.link(input))),
      ),
      ServerRpcs.toLayerHandler("work.unlink", (input) =>
        requireScope(...editors).pipe(Effect.andThen(work.unlink(input))),
      ),
      ServerRpcs.toLayerHandler("work.fanOut", (input) =>
        requireScope(...editors).pipe(Effect.andThen(work.fanOut(input))),
      ),
      ServerRpcs.toLayerHandler("work.workOn", (input) =>
        requireScope(...editors).pipe(Effect.andThen(work.workOn(input))),
      ),
      ServerRpcs.toLayerHandler("work.release", (input) =>
        requireScope(...editors).pipe(Effect.andThen(work.release(input))),
      ),
      ServerRpcs.toLayerHandler("work.claimForRun", (input) =>
        requireMachine(input.machine).pipe(
          Effect.andThen(work.claimForRun(input)),
        ),
      ),
    );
  }),
);
