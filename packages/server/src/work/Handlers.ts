/**
 * The Work service's RPC handlers, one per `work.*` tag, built from
 * `ServerRpcs`. Each refuses a scope that may not call it; the reads and
 * `changes` are open to any authenticated caller.
 */
import { ServerRpcs } from "@upkeep/api/server";
import { Service } from "@upkeep/api/work/Service";
import { Effect, Layer } from "effect";
import { requireMachine, requireScope } from "../tokens/scope.ts";

const editors = ["dashboard", "cli", "plugin"] as const;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const work = yield* Service;

    return Layer.mergeAll(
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
        requireScope(...editors).pipe(Effect.andThen(work.update(input))),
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
        requireScope("worker", ...editors).pipe(
          Effect.andThen(work.release(input)),
        ),
      ),
      ServerRpcs.toLayerHandler("work.claimForRun", (input) =>
        requireMachine(input.machine).pipe(
          Effect.andThen(work.claimForRun(input)),
        ),
      ),
    );
  }),
);
