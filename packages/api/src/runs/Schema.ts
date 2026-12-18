/**
 * The runs' shapes. A run is one firing of an automation. The `runs` table
 * holds only open runs; a finished run becomes log rows. Every way of
 * queueing goes through the one gate, by hand included, and the gate's
 * decision is shown wherever a run was asked for.
 */
import { Schema } from "effect";
import {
  AutomationId,
  DeliveryId,
  Instant,
  MachineId,
  RepoSlug,
  RunId,
  SessionId,
  Sha,
} from "../ids.ts";
import { Output, StepOutcome } from "../steps.ts";

/** What fired a run. Pushes Upkeep made carry the run that made them. */
export const Fired = Schema.TaggedUnion({
  Schedule: { cron: Schema.NonEmptyString, due: Instant },
  GitHub: {
    delivery: DeliveryId,
    event: Schema.NonEmptyString,
    action: Schema.optionalKey(Schema.String),
    repo: RepoSlug,
    sha: Schema.optionalKey(Sha),
    /** Set when the event is an echo of Upkeep's own push. */
    madeBy: Schema.optionalKey(RunId),
  },
  Upkeep: { event: Schema.NonEmptyString, repo: Schema.optionalKey(RepoSlug) },
  ByHand: {
    by: Schema.Literals(["dashboard", "cli", "session"]),
    session: Schema.optionalKey(SessionId),
    repo: Schema.optionalKey(RepoSlug),
  },
  TryIt: { repo: Schema.optionalKey(RepoSlug) },
});

export type Fired = typeof Fired.Type;

export const Refusal = Schema.Literals(["off", "parked", "own push"]);

export type Refusal = typeof Refusal.Type;

/** The gate's answer, from the pure `gate` in `server/src/runs/gate.ts`. */
export const GateDecision = Schema.TaggedUnion({
  Refused: { reason: Refusal },
  Deferred: { until: Instant },
  Merged: { into: RunId },
  Queued: {},
});

export type GateDecision = typeof GateDecision.Type;

export const RunState = Schema.Literals([
  "queued",
  "deferred",
  "leased",
  "running",
]);

export type RunState = typeof RunState.Type;

export const Lease = Schema.Struct({
  machine: MachineId,
  until: Instant,
  /** How many times the run has been leased; a lost lease requeues once. */
  attempt: Schema.Int,
});

export interface Lease extends Schema.Schema.Type<typeof Lease> {}

export const Run = Schema.Struct({
  id: RunId,
  automation: AutomationId,
  /** The definition's spec hash at queueing. */
  spec: Schema.NonEmptyString,
  fired: Fired,
  /** Other firings merged into this run by coalescing. */
  merged: Schema.Int,
  state: RunState,
  /** Outputs forced to held: Try it, and every run in the trial. */
  hold: Schema.Boolean,
  queuedAt: Instant,
  deferredUntil: Schema.optionalKey(Instant),
  lease: Schema.optionalKey(Lease),
  startedAt: Schema.optionalKey(Instant),
  step: Schema.optionalKey(Schema.Int),
});

export interface Run extends Schema.Schema.Type<typeof Run> {}

export const Queue = Schema.Struct({
  automation: AutomationId,
  fired: Fired,
});

export interface Queue extends Schema.Schema.Type<typeof Queue> {}

export const Queued = Schema.Struct({
  decision: GateDecision,
  run: Schema.optionalKey(Run),
});

export interface Queued extends Schema.Schema.Type<typeof Queued> {}

export const RunRef = Schema.Struct({ run: RunId });

export interface RunRef extends Schema.Schema.Type<typeof RunRef> {}

export const RunFilter = Schema.Struct({
  automation: Schema.optionalKey(AutomationId),
  machine: Schema.optionalKey(MachineId),
  states: Schema.optionalKey(Schema.Array(RunState)),
});

export interface RunFilter extends Schema.Schema.Type<typeof RunFilter> {}

/** A worker asking for work on its free lanes. */
export const Claim = Schema.Struct({
  machine: MachineId,
  lanes: Schema.Int,
});

export interface Claim extends Schema.Schema.Type<typeof Claim> {}

/** A run's lease, held by a machine. The channel checks `machine` against the connection's login. */
export const LeaseRef = Schema.Struct({ run: RunId, machine: MachineId });

export interface LeaseRef extends Schema.Schema.Type<typeof LeaseRef> {}

export const Progress = Schema.Struct({
  run: RunId,
  machine: MachineId,
  step: Schema.Int,
  outcome: Schema.optionalKey(StepOutcome),
});

export interface Progress extends Schema.Schema.Type<typeof Progress> {}

export const Finished = Schema.Struct({
  run: RunId,
  machine: MachineId,
  result: Schema.Literals(["nothing", "done", "held", "failed", "cancelled"]),
  summary: Schema.String,
  steps: Schema.Array(StepOutcome),
  outputs: Schema.Array(Output),
  /** Whether any step started an agent session. */
  agent: Schema.Boolean,
  /** The raw log, kept only for failed or needs-you runs, for 7 days. */
  log: Schema.optionalKey(Schema.String),
});

export interface Finished extends Schema.Schema.Type<typeof Finished> {}

/** A repository, or one automation on it, parked: the gate refuses it until unparked. */
export const Park = Schema.Struct({
  repo: RepoSlug,
  automation: Schema.optionalKey(AutomationId),
  reason: Schema.NonEmptyString,
  until: Schema.optionalKey(Instant),
  at: Instant,
});

export interface Park extends Schema.Schema.Type<typeof Park> {}

export const NewPark = Schema.Struct({
  repo: RepoSlug,
  automation: Schema.optionalKey(AutomationId),
  reason: Schema.NonEmptyString,
  until: Schema.optionalKey(Instant),
});

export interface NewPark extends Schema.Schema.Type<typeof NewPark> {}

export const Unpark = Schema.Struct({
  repo: RepoSlug,
  automation: Schema.optionalKey(AutomationId),
});

export interface Unpark extends Schema.Schema.Type<typeof Unpark> {}

/** An Upkeep event, which automations can be triggered by. */
export const UpkeepEvent = Schema.Struct({
  event: Schema.NonEmptyString,
  repo: Schema.optionalKey(RepoSlug),
});

export interface UpkeepEvent extends Schema.Schema.Type<typeof UpkeepEvent> {}

export class RunNotFound extends Schema.TaggedError<RunNotFound>()(
  "RunNotFound",
  { run: RunId },
) {}

/** A report from a machine that no longer holds the run's lease. */
export class LeaseLost extends Schema.TaggedError<LeaseLost>()("LeaseLost", {
  run: RunId,
  machine: MachineId,
}) {}
