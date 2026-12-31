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

export const Category = Schema.Literals([
  "permissions",
  "decisions",
  "failures",
  "live",
  "reports",
]);

export type Category = typeof Category.Type;

/** A button on a push that answers the held item in place (release-17: 3k). */
export const NotificationAction = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
});

export interface NotificationAction extends Schema.Schema.Type<
  typeof NotificationAction
> {}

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
  /** The group a device's `categories` switch on or off (release-17: 3k). */
  category: Schema.optionalKey(Category),
  /** When the push stops being worth showing, sent as `data.expires` (3k). */
  expires: Schema.optionalKey(Instant),
  /** Buttons that answer in place (3k). */
  actions: Schema.optionalKey(Schema.Array(NotificationAction)),
  /** Its buttons only to a device whose sign-in counts as the user's: a request on their list. */
  signedInOnly: Schema.optionalKey(Schema.Boolean),
  /** Take back the notification with this key instead of showing one (3k). */
  close: Schema.optionalKey(Schema.Boolean),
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
  /** The groups this device wants; every one when left out (release-17: 3k). */
  categories: Schema.optionalKey(Schema.Array(Category)),
});

export interface Subscription extends Schema.Schema.Type<typeof Subscription> {}

/**
 * What a device is sent, by the token that subscribed it: every alert, only
 * the replies to its light user's requests (`name` is their token's), or
 * nothing once that token is revoked.
 */
export const DeviceKind = Schema.TaggedUnion({
  Full: {},
  Light: { name: Schema.NonEmptyString },
  Revoked: {},
});

export type DeviceKind = typeof DeviceKind.Type;

export const Subscribed = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.String,
  at: Instant,
  categories: Schema.optionalKey(Schema.Array(Category)),
  /** Left out by an older server, which listed every device as a full one. */
  kind: Schema.optionalKey(DeviceKind),
});

export interface Subscribed extends Schema.Schema.Type<typeof Subscribed> {}

/** Changes which groups one device gets, without subscribing again. */
export const SetCategories = Schema.Struct({
  id: Schema.NonEmptyString,
  categories: Schema.Array(Category),
});

export interface SetCategories extends Schema.Schema.Type<
  typeof SetCategories
> {}

export const SubscriptionRef = Schema.Struct({ id: Schema.NonEmptyString });

export interface SubscriptionRef extends Schema.Schema.Type<
  typeof SubscriptionRef
> {}

/** The groups a computer's pop-ups can be in: Live Updates only go to phones. */
export const computerCategories: ReadonlyArray<Category> =
  Category.literals.filter((category) => category !== "live");

/** A computer that can show pop-ups, and which it's asked to show. */
export const Computer = Schema.Struct({
  machine: MachineId,
  /** Off, it's shown nothing, whatever its groups. */
  on: Schema.Boolean,
  categories: Schema.Array(Category),
});

export interface Computer extends Schema.Schema.Type<typeof Computer> {}

export class SubscriptionNotFound extends Schema.TaggedError<SubscriptionNotFound>()(
  "SubscriptionNotFound",
  { id: Schema.NonEmptyString },
) {}
