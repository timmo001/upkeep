/**
 * The Runs tags' handlers on the server's one RPC group. Reads and `changes`
 * are open to any authenticated caller; a worker claims and reports only for
 * its own machine; `queue` over RPC is for by-hand runs from the dashboard,
 * CLI and plugin, each as itself, and from a worker only its own machine's
 * `first-party` update, or a heal replaying the firing of a run that failed;
 * `park` is also a worker's, for a heal that parks the repository a missing
 * token, permission or tool failed on.
 */
import { Unauthorized, type TokenScope } from "@upkeep/api/infra/Schema";
import type { MachineId } from "@upkeep/api/ids";
import type { Fired, Queue } from "@upkeep/api/runs/Schema";
import { Service } from "@upkeep/api/runs/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer, Predicate } from "effect";
import { requireMachine, requireScope } from "../tokens/scope.ts";

const editors = ["dashboard", "cli", "plugin", "worker"] as const;

/** What a by-hand firing says it came from, for each scope that may queue one. */
const byHandFrom: Readonly<
  Record<TokenScope, Extract<Fired, { _tag: "ByHand" }>["by"] | undefined>
> = {
  dashboard: "dashboard",
  cli: "cli",
  plugin: "session",
  worker: undefined,
  light: undefined,
  "home-assistant": undefined,
};

const isFirstParty = (automation: string) =>
  automation.startsWith("machine-") && automation.endsWith("-first-party");

/**
 * Whether a worker may queue this: a by-hand run, from its shell or a session
 * on it, of its own machine's `first-party` stage and nothing else, placed
 * nowhere but there. It's how a builder that has pushed a fix starts the
 * upgrade that puts it live.
 */
const queuesItsFirstParty = (input: Queue, machine: MachineId | undefined) =>
  machine !== undefined &&
  input.automation === `machine-${machine}-first-party` &&
  (input.machine === undefined || input.machine === machine) &&
  Predicate.isTagged(input.fired, "ByHand") &&
  (input.fired.by === "cli" || input.fired.by === "session");

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const runs = yield* Service;

    return Layer.mergeAll(
      ServerRpcs.toLayerHandler("runs.get", (input) => runs.get(input)),
      ServerRpcs.toLayerHandler("runs.list", (input) => runs.list(input)),
      ServerRpcs.toLayerHandler("runs.parks", () => runs.parks()),
      ServerRpcs.toLayerHandler("runs.workTime", () => runs.workTime()),
      ServerRpcs.toLayerHandler("runs.changes", () => runs.changes()),
      ServerRpcs.toLayerHandler("runs.claim", (input) =>
        requireMachine(input.machine).pipe(Effect.andThen(runs.claim(input))),
      ),
      ServerRpcs.toLayerHandler("runs.heartbeat", (input) =>
        requireMachine(input.machine).pipe(
          Effect.andThen(runs.heartbeat(input)),
        ),
      ),
      ServerRpcs.toLayerHandler("runs.progress", (input) =>
        requireMachine(input.machine).pipe(
          Effect.andThen(runs.progress(input)),
        ),
      ),
      ServerRpcs.toLayerHandler("runs.finish", (input) =>
        requireMachine(input.machine).pipe(Effect.andThen(runs.finish(input))),
      ),
      ServerRpcs.toLayerHandler("runs.release", (input) =>
        requireMachine(input.machine).pipe(Effect.andThen(runs.release(input))),
      ),
      ServerRpcs.toLayerHandler("runs.queue", (input) =>
        Effect.gen(function* () {
          const caller = yield* requireScope(...editors);

          if (caller.scope === "worker") {
            // A heal retries a failed run by replaying the firing that made it,
            // never a machine's first-party update, which only it may start
            const replays =
              !Predicate.isTagged(input.fired, "ByHand") &&
              !Predicate.isTagged(input.fired, "TryIt") &&
              !isFirstParty(input.automation);

            if (!replays && !queuesItsFirstParty(input, caller.machine))
              return yield* new Unauthorized({
                message:
                  "A worker token can only queue a by-hand first-party update of its own machine, or replay the firing of a run that failed",
              });
          } else if (
            !Predicate.isTagged(input.fired, "ByHand") ||
            input.fired.by !== byHandFrom[caller.scope]
          )
            return yield* new Unauthorized({
              message: `A ${caller.scope} token can only queue a by-hand run of its own`,
            });

          return yield* runs.queue(input);
        }),
      ),
      ServerRpcs.toLayerHandler("runs.cancel", (input) =>
        requireScope(...editors).pipe(Effect.andThen(runs.cancel(input))),
      ),
      ServerRpcs.toLayerHandler("runs.park", (input) =>
        requireScope(...editors).pipe(Effect.andThen(runs.park(input))),
      ),
      ServerRpcs.toLayerHandler("runs.unpark", (input) =>
        requireScope(...editors).pipe(Effect.andThen(runs.unpark(input))),
      ),
      ServerRpcs.toLayerHandler("runs.emit", (input) =>
        requireScope("worker", "plugin", "cli").pipe(
          Effect.andThen(runs.emit(input)),
        ),
      ),
    );
  }),
);
