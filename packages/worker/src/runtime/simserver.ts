/**
 * The server's end of the channel as far as the worker uses it, for the
 * runtime's Tear model: Runs' `claim`, `heartbeat`, `progress` and `finish`
 * and Machines' `hello` and `get`, kept in plain state so the model can read
 * what the worker said. It stands in for S7's Runs and S8's Machines, which
 * the `boot` system suite runs for real, so the model can make the server
 * misbehave where the worker has to cope, while keeping the contracts the
 * worker relies on: a lease of thirty seconds that a late heartbeat can't revive
 * (the run is then another machine's, and the worker is told `LeaseLost`), a
 * finish repeated under its key succeeds without finishing again, and a
 * progress report under a repeated key changes nothing more.
 *
 * It's also made to misbehave where the worker has to cope: with `sloppy` on
 * a claim leases one run beyond the free lanes, and a run placed on another
 * machine is leased here like any other, and `hold` makes a claim wait, with
 * its runs already leased, until the model lets it answer.
 */
import type { MachineId } from "@upkeep/api/ids";
import type {
  Placement,
  Capabilities,
  Stopping,
} from "@upkeep/api/machines/Schema";
import {
  MachineNotFound,
  ProtocolMismatch,
  WrongMachine,
} from "@upkeep/api/machines/Schema";
import { Rpcs as MachineRpcs } from "@upkeep/api/machines/Rpc";
import { protocol } from "@upkeep/api/protocol";
import { Rpcs as RunRpcs } from "@upkeep/api/runs/Rpc";
import type { Run } from "@upkeep/api/runs/Schema";
import { LeaseLost, RunNotFound } from "@upkeep/api/runs/Schema";
import { Clock, Deferred, Effect, Stream } from "effect";
import { at, machineId } from "./fixtures.ts";

export const leaseMs = 30_000;

export const SimRpcs = RunRpcs.omit(
  "runs.queue",
  "runs.get",
  "runs.list",
  "runs.cancel",
  "runs.park",
  "runs.unpark",
  "runs.parks",
  "runs.emit",
  "runs.workTime",
  "runs.changes",
).merge(
  MachineRpcs.omit(
    "machines.list",
    "machines.setPlacement",
    "machines.setName",
    "machines.place",
    "machines.forget",
  ),
);

export interface SimRun {
  readonly id: string;
  readonly template: Run;
  readonly steps: number;
  /** Placed on another machine, which the server leased here anyway. */
  readonly elsewhere: boolean;
  state: "queued" | "leased" | "stolen" | "finished";
  attempt: number;
  until: number;
  /** Leased to the worker beyond its free lanes, or placed elsewhere: it must not run it. */
  refused: boolean;
  finishKey: string | undefined;
  result: string | undefined;
}

export interface ClaimCall {
  readonly asked: number;
  readonly returned: number;
  /** How many runs the worker was running when the call arrived. */
  readonly running: number;
  /** The lanes in the placement the worker last got. */
  readonly lanes: number;
}

export interface ProgressCall {
  readonly run: string;
  readonly attempt: number;
  readonly step: number;
  readonly key: string;
}

export interface FinishCall {
  readonly run: string;
  readonly key: string;
  readonly result: string;
  readonly epoch: number;
  /** Whether the worker had already been told, on this link, that it lost the lease. */
  readonly afterLost: boolean;
  readonly accepted: boolean;
}

export interface Sim {
  placement: Placement;
  /** What the worker last got in a hello or a refresh. */
  given: Placement;
  peakLanes: number;
  sloppy: boolean;
  /** Answers every hello with this refusal. */
  refuse: "protocol" | "machine" | undefined;
  caps: Capabilities | undefined;
  readonly runs: Array<SimRun>;
  readonly claims: Array<ClaimCall>;
  readonly progress: Array<ProgressCall>;
  readonly finishes: Array<FinishCall>;
  /** `run@epoch` for each LeaseLost answered: the worker saw it if the link stayed the same. */
  readonly lostOn: Set<string>;
  /** Every call the worker made about a run, by run id. */
  readonly touched: Map<string, number>;
  /** While set, a claim that has leased its runs waits on it before answering. */
  hold: Deferred.Deferred<void> | undefined;
  /** The runs the latest claim leased. */
  lastClaim: ReadonlyArray<string>;
  /** The runs the worker handed back, in order. */
  readonly releases: Array<{ readonly run: string; readonly resume: boolean }>;
  /** What the worker's latest hello said of a pending restart. */
  restart:
    | {
        readonly installed?: string | undefined;
        readonly reason?: Stopping | undefined;
      }
    | undefined;
}

export const newSim = (placement: Placement): Sim => ({
  placement,
  given: placement,
  peakLanes: placement.lanes,
  sloppy: false,
  refuse: undefined,
  caps: undefined,
  runs: [],
  claims: [],
  progress: [],
  finishes: [],
  lostOn: new Set(),
  touched: new Map(),
  hold: undefined,
  lastClaim: [],
  releases: [],
  restart: undefined,
});

const leased = (
  found: SimRun,
  machine: MachineId,
  now: number,
  state: Run["state"],
): Run =>
  Object.assign({}, found.template, {
    state,
    lease: { machine, until: at(now + leaseMs), attempt: found.attempt },
  });

/** The handlers of `SimRpcs` over the state, for one link; `running` is how many runs the worker says it's running. */
export const handlers = (
  sim: Sim,
  epoch: number,
  running: Effect.Effect<number>,
) => {
  const reap = (now: number) => {
    for (const found of sim.runs)
      if (found.state === "leased" && found.until < now) found.state = "stolen";
  };

  const find = (run: string) => sim.runs.find((found) => found.id === run);

  const touch = (run: string) =>
    sim.touched.set(run, (sim.touched.get(run) ?? 0) + 1);

  const lose = (run: Run["id"], machine: MachineId) => {
    sim.lostOn.add(`${run}@${epoch}`);

    return new LeaseLost({ run, machine });
  };

  return SimRpcs.toLayer({
    "runs.claim": ({ machine, lanes }) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        reap(now);

        const inFlight = yield* running;

        const take = sim.runs
          .filter((found) => found.state === "queued")
          // Closed to runs it still asks, and this queue has no update of its own
          .slice(0, sim.given.takesRuns ? lanes + (sim.sloppy ? 1 : 0) : 0);

        sim.claims.push({
          asked: lanes,
          returned: take.length,
          running: inFlight,
          lanes: sim.given.lanes,
        });

        take.forEach((found, index) => {
          found.state = "leased";
          found.attempt += 1;
          found.until = now + leaseMs;
          found.refused = found.elsewhere || index >= lanes;
        });

        sim.lastClaim = take.map((found) => found.id);

        const answer = take.map((found) =>
          leased(found, machine, now, "leased"),
        );

        if (sim.hold !== undefined && take.length > 0)
          yield* Deferred.await(sim.hold);

        return answer;
      }),

    "runs.heartbeat": ({ run, machine }) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        reap(now);
        touch(run);

        const found = find(run);

        if (found === undefined) return yield* new RunNotFound({ run });

        if (found.state !== "leased") return yield* lose(run, machine);

        found.until = now + leaseMs;

        return leased(found, machine, now, "running");
      }),

    "runs.progress": ({ run, machine, step, key }) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        reap(now);
        touch(run);

        const found = find(run);

        if (found === undefined) return yield* new RunNotFound({ run });

        if (found.state !== "leased") return yield* lose(run, machine);

        found.until = now + leaseMs;
        sim.progress.push({ run, attempt: found.attempt, step, key });

        return leased(found, machine, now, "running");
      }),

    "runs.finish": ({ run, machine, key, result }) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        reap(now);
        touch(run);

        const found = find(run);

        if (found === undefined) return yield* new RunNotFound({ run });

        const afterLost = sim.lostOn.has(`${run}@${epoch}`);

        const repeat = found.state === "finished" && found.finishKey === key;
        const accepted = repeat || found.state === "leased";

        sim.finishes.push({ run, key, result, epoch, afterLost, accepted });

        if (repeat) return;

        if (found.state !== "leased") return yield* lose(run, machine);

        found.state = "finished";
        found.finishKey = key;
        found.result = result;
      }),

    "runs.release": ({ run, machine, resume }) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        reap(now);

        const found = find(run);

        if (found === undefined) return yield* new RunNotFound({ run });

        if (found.state !== "leased") return yield* lose(run, machine);

        found.state = "queued";
        sim.releases.push({ run, resume });
      }),

    "machines.hello": ({ machine, protocol: spoken, capabilities, restart }) =>
      Effect.gen(function* () {
        if (spoken !== protocol || sim.refuse === "protocol")
          return yield* new ProtocolMismatch({
            server: protocol,
            worker: spoken,
          });

        if (sim.refuse === "machine")
          return yield* new WrongMachine({
            login: machineId("someone-else"),
            hello: machine,
          });

        sim.caps = capabilities;
        sim.restart = restart;
        sim.given = sim.placement;

        return {
          machine,
          serverVersion: "test",
          placement: sim.placement,
        };
      }),

    "machines.reportLoad": () => Effect.void,
    "machines.changes": () => Stream.empty,

    "machines.get": ({ machine }) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        if (sim.caps === undefined)
          return yield* new MachineNotFound({ machine });

        sim.given = sim.placement;

        return {
          id: machine,
          version: "test",
          protocol,
          capabilities: sim.caps,
          placement: sim.placement,
          connected: true,
          lastSeen: at(now),
          startedAt: at(now),
        };
      }),
  });
};
