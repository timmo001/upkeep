/**
 * The step registry: every step an automation can run, by id, with its typed
 * input. An automation's definition lists step calls; the definition parser
 * decodes each with `StepCall`, so a wrong input is a validation error, not
 * a failed run. The worker implements each step with `defineStep` in
 * `worker/src/steps/<id>/`.
 *
 * A script step checks first and starts nothing when it finds nothing. An
 * agent step starts a session only for what the script check before it
 * found, and the run records whether it started one.
 */
import { Schema } from "effect";
import type { Effect } from "effect";
import {
  AutomationId,
  CoordinatorId,
  Json,
  MachineId,
  RepoSlug,
  RunId,
  Sha,
  WorkId,
} from "./ids.ts";
import { Role } from "./sessions/Schema.ts";

/** The output contracts an agent step can be held to; the worker parses them. */
export const OutputContract = Schema.Literals([
  "findings",
  "change",
  "review",
  "report",
  "wiki-proposals",
  "answer",
]);

export type OutputContract = typeof OutputContract.Type;

/** Each step's input, by step id. */
export const StepCall = Schema.TaggedUnion({
  noop: {},
  labels: { repo: RepoSlug },
  "wiki-filing": { batch: Schema.optionalKey(Schema.Int) },
  "wiki-check": { coordinator: Schema.optionalKey(CoordinatorId) },
  "decision-check": { range: Schema.Literals(["day", "week"]) },
  "machine-stages": {
    stage: Schema.NonEmptyString,
    machine: Schema.optionalKey(MachineId),
  },
  "hass-scan": { repo: Schema.optionalKey(RepoSlug) },
  releases: {
    repo: Schema.optionalKey(RepoSlug),
    mode: Schema.Literals(["released", "unreleased"]),
  },
  ci: {
    repo: RepoSlug,
    sha: Sha,
    workflow: Schema.optionalKey(Schema.String),
  },
  notifications: {},
  activity: { coordinator: Schema.optionalKey(CoordinatorId) },
  "daily-summary": {},
  "catch-up": {
    coordinator: CoordinatorId,
    areas: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  },
  drift: {
    repo: Schema.optionalKey(RepoSlug),
    parts: Schema.Array(Schema.Literals(["pins", "sources", "branches"])),
  },
  skills: {
    repo: Schema.optionalKey(RepoSlug),
    mode: Schema.Literals(["changes", "consumers"]),
  },
  "model-check": {},
  deps: { repo: RepoSlug },
  bump: {
    repo: RepoSlug,
    package: Schema.NonEmptyString,
    version: Schema.NonEmptyString,
  },
  sync: { repo: RepoSlug },
  "stalled-updates": { repo: Schema.optionalKey(RepoSlug) },
  shepherd: {
    repo: Schema.optionalKey(RepoSlug),
    pr: Schema.optionalKey(Schema.Int),
    mode: Schema.Literals(["watch", "fix", "sweep"]),
  },
  review: {
    repo: RepoSlug,
    target: Schema.Union([
      Schema.Struct({ pr: Schema.Int }),
      Schema.Struct({ branch: Schema.NonEmptyString }),
      Schema.Struct({ from: Schema.NonEmptyString, to: Schema.NonEmptyString }),
    ]),
  },
  agent: {
    role: Role,
    prompt: Schema.NonEmptyString,
    output: OutputContract,
    repo: Schema.optionalKey(RepoSlug),
  },
});

export type StepCall = typeof StepCall.Type;

export type StepId = StepCall["_tag"];

/** The input a step with this id takes. */
export type StepInput<Id extends StepId> = Extract<StepCall, { _tag: Id }>;

/** Steps that start an agent session; every other step is a script. */
export const agentSteps: ReadonlyArray<StepId> = ["agent", "review"];

/** One thing a script check found, which an agent step may act on. */
export const Finding = Schema.Struct({
  key: Schema.NonEmptyString,
  summary: Schema.String,
  repo: Schema.optionalKey(RepoSlug),
  data: Schema.optionalKey(Json),
});

export interface Finding extends Schema.Schema.Type<typeof Finding> {}

/** An output a step made. Try it and the trial hold every one. */
export const Output = Schema.TaggedUnion({
  Push: { repo: RepoSlug, branch: Schema.NonEmptyString, sha: Sha },
  PullRequest: { repo: RepoSlug, number: Schema.Int },
  Comment: { repo: RepoSlug, number: Schema.Int, body: Schema.String },
  Labels: { repo: RepoSlug, changed: Schema.Array(Schema.String) },
  Report: { title: Schema.String, markdown: Schema.String },
  Held: { title: Schema.String, summary: Schema.String },
  Work: { work: WorkId },
});

export type Output = typeof Output.Type;

export const StepOutcome = Schema.Struct({
  outcome: Schema.Literals(["nothing", "done", "held", "failed"]),
  summary: Schema.String,
  findings: Schema.Array(Finding),
  outputs: Schema.Array(Output),
  /** Whether an agent session was started for it. */
  agent: Schema.Boolean,
});

export interface StepOutcome extends Schema.Schema.Type<typeof StepOutcome> {}

export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  step: Schema.String,
  message: Schema.String,
  /** A step that failed for a reason that will pass, such as a rate limit. */
  transient: Schema.Boolean,
}) {}

/** What every step sees of its run. */
export interface StepContext {
  readonly run: RunId;
  readonly automation: AutomationId;
  readonly coordinator: CoordinatorId;
  /** Try it and the trial: make no outputs, hold them instead. */
  readonly hold: boolean;
}

/**
 * A step: a script `check`, and `act` for what it found. `act` runs only when
 * `check` found something, so a quiet repository costs no agent.
 */
export interface Step<Id extends StepId, R> {
  readonly id: Id;
  readonly check: (
    input: StepInput<Id>,
    context: StepContext,
  ) => Effect.Effect<ReadonlyArray<Finding>, StepFailed, R>;
  readonly act: (
    findings: ReadonlyArray<Finding>,
    input: StepInput<Id>,
    context: StepContext,
  ) => Effect.Effect<StepOutcome, StepFailed, R>;
}

/** Declares a step, typed by its id's input. */
export const defineStep = <Id extends StepId, R>(step: Step<Id, R>) => step;
