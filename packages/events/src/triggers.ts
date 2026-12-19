/**
 * Which events and actions the Worker queues. The list is the union of the
 * `GitHub` triggers across the automations, given to the Worker as
 * configuration (`EVENT_TRIGGERS`, JSON), so a new automation widens it with
 * a deploy rather than an edit here. A trigger without `actions` takes every
 * action of its event; an event with no action, such as a push, matches only
 * a trigger without `actions`, as the server's `match` would.
 */
import { Schema } from "effect";

/** The parts of a `GitHub` trigger (`api/src/automations/Schema.ts`) that decide what's queued. */
export const Triggers = Schema.Array(
  Schema.Struct({
    event: Schema.NonEmptyString,
    actions: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  }),
);

export type Triggers = typeof Triggers.Type;

export const decodeTriggers = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Triggers),
);

/** Whether some trigger takes this event and action. */
export const taken = (
  triggers: Triggers,
  event: string,
  action: string | undefined,
) =>
  triggers.some(
    (trigger) =>
      trigger.event === event &&
      (trigger.actions === undefined ||
        (action !== undefined && trigger.actions.includes(action))),
  );
