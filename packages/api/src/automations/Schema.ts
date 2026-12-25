/**
 * The automations' shapes. Each automation is a wiki file,
 * `automations/<id>.md`, whose front matter the definition parser decodes
 * into a `Definition`; the store caches it and keeps live state (on or off)
 * beside it. Each run stamps the spec hash it ran. Imported automations land
 * switched off, in plain sight.
 */
import { Schema } from "effect";
import {
  AutomationId,
  CoordinatorId,
  Instant,
  Json,
  MachineId,
  RepoSlug,
  WikiPath,
} from "../ids.ts";
import { StepCall } from "../steps.ts";

/** When a run may start: fixes may run overnight, reads wait for work time. */
export const When = Schema.Literals(["work-time", "any-time", "overnight"]);

export type When = typeof When.Type;

export const Trigger = Schema.TaggedUnion({
  Schedule: { cron: Schema.NonEmptyString },
  GitHub: {
    event: Schema.NonEmptyString,
    actions: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    repos: Schema.optionalKey(Schema.Array(RepoSlug)),
    /** For `workflow_run` and `check_suite`: only these conclusions. */
    conclusions: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /** Only events by these actors, such as `github-actions[bot]`. */
    actors: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /** Never events by these actors. */
    ignoreActors: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /**
     * `open-failure`: only while the repository has an open CI failure in
     * GitHub's Attention cache, so a green build fires only when it clears
     * one and every other green build queues nothing.
     */
    onlyIf: Schema.optionalKey(Schema.Literal("open-failure")),
    /** For `workflow_run` and `check_suite`: only the workflow with this name. */
    workflow: Schema.optionalKey(Schema.NonEmptyString),
    /**
     * Only events on the repository's default branch: a push to it, or a
     * workflow or check suite that ran on it. Pull request events carry no
     * branch of their own and ignore it.
     */
    defaultBranch: Schema.optionalKey(Schema.Boolean),
  },
  Upkeep: {
    event: Schema.NonEmptyString,
    /** Only events about these repositories, such as one repository's releases. */
    repos: Schema.optionalKey(Schema.Array(RepoSlug)),
  },
  ByHand: {},
});

export type Trigger = typeof Trigger.Type;

/**
 * Who a definition's runs belong to: a coordinator, or `by-repo`, for
 * automations across repositories, where each run belongs to the coordinator
 * `coordinators.route({ repo })` gives for its bound repository, and to
 * General when it has none. `CoordinatorId` never takes the name.
 */
export const Owner = Schema.Union([Schema.Literal("by-repo"), CoordinatorId]);

export type Owner = typeof Owner.Type;

/** How bursts fold into one run. */
export const Coalesce = Schema.Literals([
  "none",
  "head-sha",
  "release-burst",
  "repo",
]);

export type Coalesce = typeof Coalesce.Type;

export const Definition = Schema.Struct({
  id: AutomationId,
  title: Schema.NonEmptyString,
  description: Schema.String,
  coordinator: Owner,
  /** Whether the definition asks to be on; the store's state wins once set. */
  enabled: Schema.Boolean,
  triggers: Schema.Array(Trigger),
  when: When,
  coalesce: Coalesce,
  /** The first step is always a script check. */
  steps: Schema.NonEmptyArray(StepCall),
  /** Runs only on this machine, such as a machine's own stages. */
  machine: Schema.optionalKey(MachineId),
  /**
   * The machines its runs go to first, in order: each to the first that would
   * take it now. Never set with `machine`.
   */
  prefer: Schema.optionalKey(Schema.Array(MachineId)),
  /** Where the definition came from, such as `grok-build`. Imports land off. */
  source: Schema.optionalKey(Schema.NonEmptyString),
});

export interface Definition extends Schema.Schema.Type<typeof Definition> {}

/** A definition with its live state and spec hash. */
export const Automation = Schema.Struct({
  definition: Definition,
  path: WikiPath,
  spec: Schema.NonEmptyString,
  enabled: Schema.Boolean,
  lastRun: Schema.optionalKey(Instant),
  nextRun: Schema.optionalKey(Instant),
});

export interface Automation extends Schema.Schema.Type<typeof Automation> {}

export const Issue = Schema.Struct({
  path: Schema.String,
  message: Schema.String,
});

export interface Issue extends Schema.Schema.Type<typeof Issue> {}

export const AutomationRef = Schema.Struct({ automation: AutomationId });

export interface AutomationRef extends Schema.Schema.Type<
  typeof AutomationRef
> {}

export const AutomationFilter = Schema.Struct({
  /** A coordinator's own automations, or `by-repo` for those routed by repository. */
  coordinator: Schema.optionalKey(Owner),
  enabled: Schema.optionalKey(Schema.Boolean),
});

export interface AutomationFilter extends Schema.Schema.Type<
  typeof AutomationFilter
> {}

export const Validate = Schema.Struct({
  path: WikiPath,
  text: Schema.String,
});

export interface Validate extends Schema.Schema.Type<typeof Validate> {}

export const SetEnabled = Schema.Struct({
  automation: AutomationId,
  enabled: Schema.Boolean,
});

export interface SetEnabled extends Schema.Schema.Type<typeof SetEnabled> {}

export const TryIt = Schema.Struct({
  automation: AutomationId,
  repo: Schema.optionalKey(RepoSlug),
});

export interface TryIt extends Schema.Schema.Type<typeof TryIt> {}

export const Reloaded = Schema.Struct({
  loaded: Schema.Int,
  invalid: Schema.Array(
    Schema.Struct({ path: WikiPath, issues: Schema.Array(Issue) }),
  ),
});

export interface Reloaded extends Schema.Schema.Type<typeof Reloaded> {}

/** An edited definition to write back to the wiki, as he saved it. */
export const Save = Schema.Struct({
  path: WikiPath,
  text: Schema.String,
});

export interface Save extends Schema.Schema.Type<typeof Save> {}

/**
 * State an automation's steps keep between runs, by key: cursors (`cursor/
 * <step>/<repo>`), release reviews (`release-review/<repo>@<version>`),
 * source state (`source/<repo>`) and repository consumers
 * (`consumers/<repo>`). Automations owns it; Shepherd's pull requests are
 * GitHub's, and branch claims are Work's.
 */
export const StepState = Schema.Struct({
  automation: AutomationId,
  key: Schema.NonEmptyString,
  value: Json,
  updatedAt: Instant,
});

export interface StepState extends Schema.Schema.Type<typeof StepState> {}

export const StateRef = Schema.Struct({
  automation: AutomationId,
  key: Schema.NonEmptyString,
});

export interface StateRef extends Schema.Schema.Type<typeof StateRef> {}

export const StateOf = Schema.Struct({
  automation: AutomationId,
  /** Only keys starting with this. */
  prefix: Schema.optionalKey(Schema.String),
});

export interface StateOf extends Schema.Schema.Type<typeof StateOf> {}

export const SetState = Schema.Struct({
  automation: AutomationId,
  key: Schema.NonEmptyString,
  value: Json,
  /** Only for imported state, which keeps its original time. */
  at: Schema.optionalKey(Instant),
});

export interface SetState extends Schema.Schema.Type<typeof SetState> {}

export class AutomationNotFound extends Schema.TaggedError<AutomationNotFound>()(
  "AutomationNotFound",
  { automation: AutomationId },
) {}

export class InvalidDefinition extends Schema.TaggedError<InvalidDefinition>()(
  "InvalidDefinition",
  { path: WikiPath, issues: Schema.Array(Issue) },
) {}

/** The wiki couldn't take the saved file; nothing changed. */
export class SaveFailed extends Schema.TaggedError<SaveFailed>()("SaveFailed", {
  path: WikiPath,
  message: Schema.String,
}) {}

export class StateNotFound extends Schema.TaggedError<StateNotFound>()(
  "StateNotFound",
  { automation: AutomationId, key: Schema.NonEmptyString },
) {}
