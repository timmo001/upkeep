/**
 * The notifier's shapes: one decider for phone and desktop pushes. It draws
 * attention only for what he started or joined (any hour), urgent things,
 * and what Held marks urgent; otherwise nights and weekends are quiet.
 */
import { Schema } from "effect";
import {
  CoordinatorId,
  HeldId,
  Instant,
  MachineId,
  SessionId,
} from "../ids.ts";

export const Notification = Schema.Struct({
  title: Schema.NonEmptyString,
  body: Schema.String,
  url: Schema.optionalKey(Schema.String),
  coordinator: Schema.optionalKey(CoordinatorId),
  held: Schema.optionalKey(HeldId),
  session: Schema.optionalKey(SessionId),
  urgent: Schema.Boolean,
  /** A conversation he started or joined is active at any hour. */
  active: Schema.Boolean,
  /** Notifications with the same key replace each other. */
  key: Schema.NonEmptyString,
});

export interface Notification extends Schema.Schema.Type<typeof Notification> {}

export const Target = Schema.TaggedUnion({
  Phone: { subscription: Schema.NonEmptyString },
  Desktop: { machine: MachineId },
});

export type Target = typeof Target.Type;

export const Decision = Schema.TaggedUnion({
  Sent: { targets: Schema.Array(Target) },
  Quiet: {
    reason: Schema.Literals(["night", "weekend", "away", "duplicate", "muted"]),
  },
});

export type Decision = typeof Decision.Type;

/** A browser push subscription, as the Push API gives it. */
export const Subscription = Schema.Struct({
  endpoint: Schema.NonEmptyString,
  keys: Schema.Struct({ p256dh: Schema.String, auth: Schema.String }),
  label: Schema.String,
});

export interface Subscription extends Schema.Schema.Type<typeof Subscription> {}

export const Subscribed = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.String,
  at: Instant,
});

export interface Subscribed extends Schema.Schema.Type<typeof Subscribed> {}

export const SubscriptionRef = Schema.Struct({ id: Schema.NonEmptyString });

export interface SubscriptionRef extends Schema.Schema.Type<
  typeof SubscriptionRef
> {}

export class SubscriptionNotFound extends Schema.TaggedError<SubscriptionNotFound>()(
  "SubscriptionNotFound",
  { id: Schema.NonEmptyString },
) {}
