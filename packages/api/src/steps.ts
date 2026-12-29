/**
 * The step registry: every step an automation can run, by id, with its typed
 * input. An automation's definition lists step calls; the definition parser
 * decodes each with `StepCall`, so a wrong input is a validation error, not
 * a failed run. Fields a firing supplies (the repository, the commit, the
 * package and version) may be left out of a definition: Runs binds them
 * from the firing when it queues the run, and a claimed run carries its
 * steps bound. The worker implements each step with `defineStep` in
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
  HeldId,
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

/** Each step's input, by step id, as a definition writes it. */
export const StepCall = Schema.TaggedUnion({
  noop: {},
  labels: { repo: Schema.optionalKey(RepoSlug) },
  "wiki-filing": { batch: Schema.optionalKey(Schema.Int) },
  "wiki-check": { coordinator: Schema.optionalKey(CoordinatorId) },
  "decision-check": { range: Schema.Literals(["day", "week"]) },
  "machine-stages": {
    stage: Schema.NonEmptyString,
    machine: Schema.optionalKey(MachineId),
  },
  "hass-scan": {
    repo: Schema.optionalKey(RepoSlug),
    /** Which parts of the scan to run; all of them when absent. */
    sections: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  },
  releases: {
    repo: Schema.optionalKey(RepoSlug),
    mode: Schema.Literals(["released", "unreleased"]),
  },
  ci: {
    repo: Schema.optionalKey(RepoSlug),
    sha: Schema.optionalKey(Sha),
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
  /**
   * Commits on the default branch since the step's cursor, by people rather
   * than bots, leaving out docs- and lockfile-only changes; with `paths`,
   * only commits touching them. Without `repo`: the firing's repository,
   * else every tracked one.
   */
  "commits-since": {
    repo: Schema.optionalKey(RepoSlug),
    paths: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    ignoreActors: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  },
  /** Public repositories of `owner` made or pushed since the cursor, for an agent to weigh against a site's project list. */
  "projects-candidates": { owner: Schema.NonEmptyString },
  /** New or regressed triage issues with these labels (`worth` when absent) not already passed on. */
  triage: { labels: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)) },
  /** Kestrel's sources, clocks, storage and recording gaps past their thresholds. */
  "kestrel-health": {},
  deps: { repo: Schema.optionalKey(RepoSlug) },
  /**
   * Open Dependabot alerts with a fix. Without `repo`, and when the firing
   * names none, every tracked repository, sending each on as `alerts.found`.
   */
  alerts: { repo: Schema.optionalKey(RepoSlug) },
  bump: {
    repo: Schema.optionalKey(RepoSlug),
    package: Schema.optionalKey(Schema.NonEmptyString),
    version: Schema.optionalKey(Schema.NonEmptyString),
  },
  sync: { repo: Schema.optionalKey(RepoSlug) },
  "stalled-updates": { repo: Schema.optionalKey(RepoSlug) },
  shepherd: {
    repo: Schema.optionalKey(RepoSlug),
    pr: Schema.optionalKey(Schema.Int),
    mode: Schema.Literals(["watch", "fix", "sweep"]),
  },
  review: {
    repo: Schema.optionalKey(RepoSlug),
    target: Schema.optionalKey(
      Schema.Union([
        Schema.Struct({ pr: Schema.Int }),
        Schema.Struct({ branch: Schema.NonEmptyString }),
        Schema.Struct({
          from: Schema.NonEmptyString,
          to: Schema.NonEmptyString,
        }),
      ]),
    ),
    /** Minutes the reviewer may take before it's stopped and the step fails. */
    timeBox: Schema.optionalKey(Schema.Int),
  },
  /**
   * What a review item's answer does: lands it, sends it back or drops it.
   * Runs queues it when the item is answered, with the item in the firing's
   * `payload.held`; a definition leaves `held` out.
   */
  "review-settle": { held: Schema.optionalKey(HeldId) },
  /** What a failed run needs: a retry, a park and a held failure, or an investigator; reads the `automation.failed` event it was fired by. */
  heal: {},
  agent: {
    role: Role,
    prompt: Schema.NonEmptyString,
    /** A prompt per finding kind; findings of a kind not named here get `prompt`. */
    prompts: Schema.optionalKey(
      Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString),
    ),
    output: OutputContract,
    repo: Schema.optionalKey(RepoSlug),
    /** Minutes each agent may take before it's stopped and the step fails. */
    timeBox: Schema.optionalKey(Schema.Int),
  },
});

export type StepCall = typeof StepCall.Type;

export type StepId = StepCall["_tag"];

/**
 * What a firing supplies to the steps it runs. Runs works these out from
 * `Fired` when it queues a run, and `bind` fills them into the steps.
 */
export const Bindings = Schema.Struct({
  repo: Schema.optionalKey(RepoSlug),
  sha: Schema.optionalKey(Sha),
  branch: Schema.optionalKey(Schema.NonEmptyString),
  pr: Schema.optionalKey(Schema.Int),
  workflow: Schema.optionalKey(Schema.NonEmptyString),
  package: Schema.optionalKey(Schema.NonEmptyString),
  version: Schema.optionalKey(Schema.NonEmptyString),
  actor: Schema.optionalKey(Schema.NonEmptyString),
  /** The rest of an Upkeep event's payload. */
  payload: Schema.optionalKey(Json),
});

export interface Bindings extends Schema.Schema.Type<typeof Bindings> {}

/**
 * The fields a firing fills when a definition leaves them out, by step id,
 * each named after the `Bindings` field it comes from (`review.target` takes
 * `{ pr }`, else a `payload.range`, else `{ branch }`). After binding, every
 * one of these must be set or the run is refused as `unbound`, so a step
 * never runs on a half-filled input.
 */
export const bindable = {
  labels: ["repo"],
  ci: ["repo", "sha"],
  bump: ["repo", "package", "version"],
  sync: ["repo"],
  review: ["repo", "target"],
} as const satisfies Partial<Record<StepId, ReadonlyArray<string>>>;

type Bindable = typeof bindable;

type Bound<C> = C extends { readonly _tag: infer T }
  ? T extends keyof Bindable
    ? C & {
        readonly [K in Bindable[T][number] & keyof C]-?: Exclude<
          C[K],
          undefined
        >;
      }
    : C
  : never;

/** A step call after binding: every bindable field is set. */
export type BoundCall = Bound<StepCall>;

/** The input a step with this id takes, bound. */
export type StepInput<Id extends StepId> = Extract<BoundCall, { _tag: Id }>;

const requiredBindings: Partial<Record<StepId, ReadonlyArray<string>>> =
  bindable;

/** Whether a run's step came bound, as Runs promises; the worker checks before running it. */
export const isBound = (call: StepCall): call is BoundCall =>
  (requiredBindings[call._tag] ?? []).every((field) => field in call);

/** Steps with no script check of their own; a definition can't start with one. */
export const agentOnlySteps: ReadonlyArray<StepId> = ["agent"];

/**
 * Steps that may start an agent session: the agent-only steps, and script
 * steps whose `act` starts one for what their check found (Shepherd's fixes,
 * the wiki check). Machines that can't run agents don't take them.
 */
export const agentSteps: ReadonlyArray<StepId> = [
  "agent",
  "review",
  "shepherd",
  "wiki-check",
];

/** One thing a script check found, which an agent step may act on. */
export const Finding = Schema.Struct({
  key: Schema.NonEmptyString,
  /** What sort of finding it is, which picks the agent step's prompt. */
  kind: Schema.optionalKey(Schema.NonEmptyString),
  summary: Schema.String,
  repo: Schema.optionalKey(RepoSlug),
  data: Schema.optionalKey(Json),
});

export interface Finding extends Schema.Schema.Type<typeof Finding> {}

/** An output a step made. Try it and the trial hold every one. */
export const Output = Schema.TaggedUnion({
  Push: {
    repo: RepoSlug,
    branch: Schema.NonEmptyString,
    sha: Sha,
    /** The first commit of the push, when the run made more than one. */
    first: Schema.optionalKey(Sha),
    /** It only brought the branch up to date with its base, by merging or rebasing. */
    updated: Schema.optionalKey(Schema.Boolean),
  },
  PullRequest: { repo: RepoSlug, number: Schema.Int },
  Comment: { repo: RepoSlug, number: Schema.Int, body: Schema.String },
  Labels: { repo: RepoSlug, changed: Schema.Array(Schema.String) },
  Report: {
    /** Stable across runs, so one report can link to another. */
    id: Schema.NonEmptyString,
    title: Schema.String,
    markdown: Schema.String,
    /** Where the exported report can be opened, once it's shared. */
    link: Schema.optionalKey(Schema.NonEmptyString),
  },
  Held: { held: HeldId, title: Schema.String, summary: Schema.String },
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
  readonly machine: MachineId;
  /** What the firing supplied, for steps that read more than their input. */
  readonly bindings: Bindings;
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
