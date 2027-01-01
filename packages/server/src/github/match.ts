/**
 * Which automations a GitHub event fires, a pure module. An automation
 * matches when one of its `GitHub` triggers names the event and every filter
 * it gives passes. That is the run-volume cut for `ci`: its green trigger
 * says `onlyIf: open-failure`, so a green build queues nothing unless it
 * clears a failure, and `ignoreActors` keeps bots' pushes out. Disabled
 * automations still match; the gate refuses them, as on every path.
 */
import type { Definition, Trigger } from "@upkeep/api/automations/Schema";
import type { AutomationId, RepoSlug } from "@upkeep/api/ids";
import type { Event } from "@upkeep/api/github/Schema";
import { Predicate } from "effect";
import { takesTurns } from "../runs/gate.ts";

/** Whether the repository has an open CI failure, for the workflow when the event names one. */
export type OpenFailure = (
  repo: RepoSlug,
  workflow: string | undefined,
) => boolean;

type GitHubTrigger = Extract<Trigger, { readonly _tag: "GitHub" }>;

/** Events whose branch can be the default branch; others have no branch of their own. */
const branchEvents: ReadonlyArray<string> = [
  "push",
  "workflow_run",
  "check_suite",
];

const passes = (
  trigger: GitHubTrigger,
  event: Event,
  openFailure: OpenFailure,
) =>
  trigger.event === event.event &&
  (trigger.actions === undefined ||
    (event.action !== undefined && trigger.actions.includes(event.action))) &&
  (trigger.repos === undefined || trigger.repos.includes(event.repo)) &&
  (trigger.conclusions === undefined ||
    (event.conclusion !== undefined &&
      trigger.conclusions.includes(event.conclusion))) &&
  (trigger.actors === undefined || trigger.actors.includes(event.actor)) &&
  (trigger.ignoreActors === undefined ||
    !trigger.ignoreActors.includes(event.actor)) &&
  (trigger.workflow === undefined || trigger.workflow === event.workflow) &&
  (trigger.defaultBranch !== true ||
    !branchEvents.includes(event.event) ||
    event.defaultBranch === true) &&
  (trigger.onlyIf === undefined || openFailure(event.repo, event.workflow));

export const match = (
  event: Event,
  automations: ReadonlyArray<Definition>,
  openFailure: OpenFailure,
): ReadonlyArray<AutomationId> =>
  automations.flatMap((automation) =>
    // A dependency run has nothing new to find in a push that changed none of
    // the files it looks at
    !(event.dependencies === false && takesTurns(automation)) &&
    automation.triggers.some(
      (trigger) =>
        Predicate.isTagged(trigger, "GitHub") &&
        passes(trigger, event, openFailure),
    )
      ? [automation.id]
      : [],
  );
