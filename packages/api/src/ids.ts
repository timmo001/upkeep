/**
 * The ids and small values every service shares: who, what and where. Each id
 * is a branded string, so a session id can't be passed where a work id is
 * wanted. The server makes new ids from Effect's `Random`, so Tear can replay
 * a whole system.
 */
import { Schema } from "effect";

const slug = /^[a-z0-9][a-z0-9-]*$/;

/**
 * A coordinator, such as `general` or `home-assistant`. `by-repo` is never
 * one: an automation names it to route each run by its repository.
 */
export const CoordinatorId = Schema.String.check(
  Schema.isPattern(/^(?!by-repo$)[a-z0-9][a-z0-9-]*$/),
).pipe(Schema.brand("CoordinatorId"));

export type CoordinatorId = typeof CoordinatorId.Type;

/** The seven coordinators the switch starts with, General first. */
export const builtInCoordinators = [
  "general",
  "upkeep",
  "home-assistant",
  "groundwork",
  "kestrel",
  "machines",
  "system-bridge",
] as const;

/** A message in a light user's thread; their own is what a coordinator replies to. */
export const RequestId = Schema.NonEmptyString.pipe(Schema.brand("RequestId"));

export type RequestId = typeof RequestId.Type;

/** A GitHub repository, `owner/name`. */
export const RepoSlug = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
).pipe(Schema.brand("RepoSlug"));

export type RepoSlug = typeof RepoSlug.Type;

/** A full 40-character commit SHA. */
export const Sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)).pipe(
  Schema.brand("Sha"),
);

export type Sha = typeof Sha.Type;

/** An OpenCode session, as OpenCode names it. */
export const SessionId = Schema.NonEmptyString.pipe(Schema.brand("SessionId"));

export type SessionId = typeof SessionId.Type;

/** A machine that runs a worker, by the name it connects with. */
export const MachineId = Schema.String.check(Schema.isPattern(slug)).pipe(
  Schema.brand("MachineId"),
);

export type MachineId = typeof MachineId.Type;

export const ProjectId = Schema.NonEmptyString.pipe(Schema.brand("ProjectId"));

export type ProjectId = typeof ProjectId.Type;

export const GoalId = Schema.NonEmptyString.pipe(Schema.brand("GoalId"));

export type GoalId = typeof GoalId.Type;

export const WorkId = Schema.NonEmptyString.pipe(Schema.brand("WorkId"));

export type WorkId = typeof WorkId.Type;

/** An automation, by its wiki file's name: `automations/<id>.md`. */
export const AutomationId = Schema.String.check(Schema.isPattern(slug)).pipe(
  Schema.brand("AutomationId"),
);

export type AutomationId = typeof AutomationId.Type;

export const RunId = Schema.NonEmptyString.pipe(Schema.brand("RunId"));

export type RunId = typeof RunId.Type;

export const HeldId = Schema.NonEmptyString.pipe(Schema.brand("HeldId"));

export type HeldId = typeof HeldId.Type;

export const LogEntryId = Schema.NonEmptyString.pipe(
  Schema.brand("LogEntryId"),
);

export type LogEntryId = typeof LogEntryId.Type;

export const CheckId = Schema.NonEmptyString.pipe(Schema.brand("CheckId"));

export type CheckId = typeof CheckId.Type;

export const MessageId = Schema.NonEmptyString.pipe(Schema.brand("MessageId"));

export type MessageId = typeof MessageId.Type;

/** A Plannotator Inbox thread. */
export const InboxThreadId = Schema.NonEmptyString.pipe(
  Schema.brand("InboxThreadId"),
);

export type InboxThreadId = typeof InboxThreadId.Type;

/** A message in a Plannotator Inbox thread. */
export const InboxMessageId = Schema.NonEmptyString.pipe(
  Schema.brand("InboxMessageId"),
);

export type InboxMessageId = typeof InboxMessageId.Type;

/** A wiki page, by its path in the wiki, such as `repos/timmo001/upkeep`. */
export const WikiPath = Schema.NonEmptyString.pipe(Schema.brand("WikiPath"));

export type WikiPath = typeof WikiPath.Type;

/** A GitHub webhook delivery, which de-duplicates events. */
export const DeliveryId = Schema.NonEmptyString.pipe(
  Schema.brand("DeliveryId"),
);

export type DeliveryId = typeof DeliveryId.Type;

/** A point in time, ISO 8601 on the wire. */
export const Instant = Schema.DateTimeUtcFromString;

export type Instant = typeof Instant.Type;

/** A free-form JSON value, such as a step's findings. */
export const Json = Schema.Json;

export type Json = typeof Json.Type;
