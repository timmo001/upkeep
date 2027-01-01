/**
 * The runs' shapes. A run is one firing of an automation. The `runs` table
 * holds only open runs; a finished run becomes log rows. Every way of
 * queueing goes through the one gate, by hand included, and the gate's
 * decision is shown wherever a run was asked for. A run carries the
 * definition it was queued with and its steps bound to the firing, so a
 * worker runs what was decided at queueing even if the wiki file changes.
 */
import { Schema } from "effect";
import { Definition } from "../automations/Schema.ts";
import {
  AutomationId,
  CoordinatorId,
  DeliveryId,
  Instant,
  Json,
  MachineId,
  RepoSlug,
  RunId,
  SessionId,
  Sha,
} from "../ids.ts";
import { Bindings, Output, StepCall, StepOutcome } from "../steps.ts";

/** What fired a run. Pushes Upkeep made carry the run that made them. */
export const Fired = Schema.TaggedUnion({
  Schedule: { cron: Schema.NonEmptyString, due: Instant },
  GitHub: {
    delivery: DeliveryId,
    event: Schema.NonEmptyString,
    action: Schema.optionalKey(Schema.String),
    repo: RepoSlug,
    sha: Schema.optionalKey(Sha),
    branch: Schema.optionalKey(Schema.NonEmptyString),
    pr: Schema.optionalKey(Schema.Int),
    workflow: Schema.optionalKey(Schema.NonEmptyString),
    package: Schema.optionalKey(Schema.NonEmptyString),
    version: Schema.optionalKey(Schema.NonEmptyString),
    actor: Schema.optionalKey(Schema.NonEmptyString),
    /** Set when the event is an echo of Upkeep's own push. */
    madeBy: Schema.optionalKey(RunId),
  },
  Upkeep: {
    event: Schema.NonEmptyString,
    repo: Schema.optionalKey(RepoSlug),
    package: Schema.optionalKey(Schema.NonEmptyString),
    version: Schema.optionalKey(Schema.NonEmptyString),
    payload: Schema.optionalKey(Json),
  },
  ByHand: {
    by: Schema.Literals(["dashboard", "cli", "session"]),
    session: Schema.optionalKey(SessionId),
    repo: Schema.optionalKey(RepoSlug),
    /** Anything else he gives, bound like an event's. */
    bindings: Schema.optionalKey(Bindings),
  },
  TryIt: {
    repo: Schema.optionalKey(RepoSlug),
    bindings: Schema.optionalKey(Bindings),
  },
});

export type Fired = typeof Fired.Type;

/** `unbound`: a step still lacks a field the firing should have supplied. */
export const Refusal = Schema.Literals([
  "off",
  "parked",
  "own push",
  "unbound",
]);

export type Refusal = typeof Refusal.Type;

/** The gate's answer, from the pure `gate` in `server/src/runs/gate.ts`. */
export const GateDecision = Schema.TaggedUnion({
  Refused: { reason: Refusal },
  Deferred: { until: Instant },
  /** `until` puts off a run still gathering pushes. */
  Merged: { into: RunId, until: Schema.optionalKey(Instant) },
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
  /** The definition as it was at queueing; the worker runs this, not the wiki's latest. */
  definition: Definition,
  /** The definition's steps with the firing's bindings filled in. */
  steps: Schema.NonEmptyArray(StepCall),
  bindings: Bindings,
  /**
   * Who the run belongs to, settled when it's queued: the definition's
   * coordinator, or for a `by-repo` definition the one `coordinators.route`
   * gives for the bound repository (General with none). Sessions, Live and
   * the Log read this, never `definition.coordinator`.
   */
  coordinator: CoordinatorId,
  fired: Fired,
  /** Other firings merged into this run by coalescing. */
  merged: Schema.Int,
  state: RunState,
  /** Outputs forced to held: Try it, and every run in the trial. */
  hold: Schema.Boolean,
  /** Only this machine may claim it, such as for a machine's own stages. */
  machine: Schema.optionalKey(MachineId),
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
  /** Places the run on this machine, over the definition's own `machine`. */
  machine: Schema.optionalKey(MachineId),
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

/**
 * A worker giving a run back, because it's restarting: the lease goes and the
 * run is queued again, to be claimed as a new attempt. With `resume` the run
 * left work on this machine its next attempt picks up (an agent session, its
 * worktree), so only this machine may claim it.
 */
export const Release = Schema.Struct({
  run: RunId,
  machine: MachineId,
  resume: Schema.Boolean,
});

export interface Release extends Schema.Schema.Type<typeof Release> {}

export const Progress = Schema.Struct({
  /** Repeating a key changes nothing more. */
  key: Schema.NonEmptyString,
  run: RunId,
  machine: MachineId,
  step: Schema.Int,
  outcome: Schema.optionalKey(StepOutcome),
});

export interface Progress extends Schema.Schema.Type<typeof Progress> {}

export const Finished = Schema.Struct({
  /** Repeating a key after the run finished succeeds without finishing it again. */
  key: Schema.NonEmptyString,
  run: RunId,
  machine: MachineId,
  /** `interrupted` is a run he stopped from the dashboard (release-17: 4g). */
  result: Schema.Literals([
    "nothing",
    "done",
    "held",
    "failed",
    "cancelled",
    "interrupted",
  ]),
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

/** An Upkeep event, which automations can be triggered by. Its fields bind into the steps it fires. */
export const UpkeepEvent = Schema.Struct({
  event: Schema.NonEmptyString,
  repo: Schema.optionalKey(RepoSlug),
  package: Schema.optionalKey(Schema.NonEmptyString),
  version: Schema.optionalKey(Schema.NonEmptyString),
  payload: Schema.optionalKey(Json),
});

export interface UpkeepEvent extends Schema.Schema.Type<typeof UpkeepEvent> {}

/** Whether now is work time, for the dashboard and the notifier. */
export const WorkTimeStatus = Schema.Struct({
  workTime: Schema.Boolean,
  /** The hours say work, but he's on leave. */
  away: Schema.Boolean,
  /** When work time next starts or ends. */
  changesAt: Instant,
});

export interface WorkTimeStatus extends Schema.Schema.Type<
  typeof WorkTimeStatus
> {}

/** A change to an open run, or its end, from an in-process pubsub. */
export const RunChange = Schema.TaggedUnion({
  Changed: { run: Run },
  Ended: {
    run: RunId,
    automation: AutomationId,
    result: Finished.fields.result,
  },
});

export type RunChange = typeof RunChange.Type;

export class RunNotFound extends Schema.TaggedError<RunNotFound>()(
  "RunNotFound",
  { run: RunId },
) {}

/** A report from a machine that no longer holds the run's lease. */
export class LeaseLost extends Schema.TaggedError<LeaseLost>()("LeaseLost", {
  run: RunId,
  machine: MachineId,
}) {}
