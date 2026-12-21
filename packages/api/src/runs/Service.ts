/**
 * The Runs service: the queue, the one gate, the one scheduler with
 * catch-up, leases, parks and Upkeep events. `queue` is the only way a run
 * is made, so the gate decides for schedules, events and by-hand runs alike.
 * Workers claim runs for their free lanes; a lease that lapses requeues the
 * run once. The server implements it in `server/src/runs/`.
 */
import { Context, type Effect, type Stream } from "effect";
import type { AutomationNotFound } from "../automations/Schema.ts";
import type {
  Claim,
  Finished,
  LeaseLost,
  LeaseRef,
  NewPark,
  Park,
  Progress,
  Queue,
  Queued,
  Release,
  Run,
  RunChange,
  RunFilter,
  RunNotFound,
  RunRef,
  Unpark,
  UpkeepEvent,
  WorkTimeStatus,
} from "./Schema.ts";

export interface Interface {
  /** Asks the gate; makes a run only when it says Queued. */
  readonly queue: (input: Queue) => Effect.Effect<Queued, AutomationNotFound>;
  readonly get: (input: RunRef) => Effect.Effect<Run, RunNotFound>;
  readonly list: (input: RunFilter) => Effect.Effect<ReadonlyArray<Run>>;
  readonly cancel: (input: RunRef) => Effect.Effect<void, RunNotFound>;
  /** Leases up to `lanes` runs this machine can take, never one placed on another machine. */
  readonly claim: (input: Claim) => Effect.Effect<ReadonlyArray<Run>>;
  /** Extends the lease; fails once another machine holds it. */
  readonly heartbeat: (
    input: LeaseRef,
  ) => Effect.Effect<Run, RunNotFound | LeaseLost>;
  readonly progress: (
    input: Progress,
  ) => Effect.Effect<Run, RunNotFound | LeaseLost>;
  /** Ends the run: its rows go to the log and it leaves the table. */
  readonly finish: (
    input: Finished,
  ) => Effect.Effect<void, RunNotFound | LeaseLost>;
  /** Gives a run back for a restart: queued again, as a new attempt, and pinned to its machine when it left work there. */
  readonly release: (
    input: Release,
  ) => Effect.Effect<void, RunNotFound | LeaseLost>;
  readonly park: (input: NewPark) => Effect.Effect<Park>;
  readonly unpark: (input: Unpark) => Effect.Effect<void>;
  readonly parks: () => Effect.Effect<ReadonlyArray<Park>>;
  /** Fires the automations an Upkeep event triggers, each through the gate. */
  readonly emit: (input: UpkeepEvent) => Effect.Effect<ReadonlyArray<Queued>>;
  /** Whether now is work time, from the hours in Settings and his leave. */
  readonly workTime: () => Effect.Effect<WorkTimeStatus>;
  /** Every queued, leased, progressed and ended run, from an in-process pubsub. */
  readonly changes: () => Stream.Stream<RunChange>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/runs/Service",
) {}
