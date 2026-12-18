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
  },
  Upkeep: { event: Schema.NonEmptyString },
  ByHand: {},
});

export type Trigger = typeof Trigger.Type;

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
  coordinator: CoordinatorId,
  /** Whether the definition asks to be on; the store's state wins once set. */
  enabled: Schema.Boolean,
  triggers: Schema.Array(Trigger),
  when: When,
  coalesce: Coalesce,
  /** The first step is always a script check. */
  steps: Schema.NonEmptyArray(StepCall),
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
  coordinator: Schema.optionalKey(CoordinatorId),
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

export class AutomationNotFound extends Schema.TaggedError<AutomationNotFound>()(
  "AutomationNotFound",
  { automation: AutomationId },
) {}

export class InvalidDefinition extends Schema.TaggedError<InvalidDefinition>()(
  "InvalidDefinition",
  { path: WikiPath, issues: Schema.Array(Issue) },
) {}
