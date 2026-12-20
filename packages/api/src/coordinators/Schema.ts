/**
 * The coordinators' shapes: the seven records with their descriptions and
 * remits, routing, and the messages they send each other (handovers, FYIs,
 * asks and replies). An FYI wakes nobody; a handover can be declined once,
 * with a reason, after which it goes to General.
 */
import { Schema } from "effect";
import { HeldKind } from "../held/Schema.ts";
import {
  CoordinatorId,
  HeldId,
  Instant,
  MachineId,
  MessageId,
  RepoSlug,
  SessionId,
  WikiPath,
  WorkId,
} from "../ids.ts";

/**
 * What a coordinator owns. Repositories and owner globs (`home-assistant/*`)
 * are the usual entries; a path entry owns one folder of a repository, as
 * System Bridge does Home Assistant Core's integration, and ranks above
 * owner globs.
 */
export const Remit = Schema.Struct({
  repos: Schema.Array(RepoSlug),
  ownerGlobs: Schema.Array(Schema.NonEmptyString),
  paths: Schema.Array(
    Schema.Struct({ repo: RepoSlug, path: Schema.NonEmptyString }),
  ),
  machines: Schema.Array(MachineId),
  topics: Schema.Array(Schema.NonEmptyString),
});

export interface Remit extends Schema.Schema.Type<typeof Remit> {}

/** Why a checkpoint starts: a work item is done, the user pressed Start fresh, or the session is old. */
export const CheckpointReason = Schema.Literals([
  "work-done",
  "by-hand",
  "age",
]);

export type CheckpointReason = typeof CheckpointReason.Type;

/**
 * Where a coordinator is in its checkpoints: one asked for and not yet taken
 * (the coordinator has been told to save its state and start fresh), and
 * when the last one finished.
 */
export const Checkpoint = Schema.Struct({
  pending: Schema.optionalKey(
    Schema.Struct({ at: Instant, reason: CheckpointReason }),
  ),
  lastAt: Schema.optionalKey(Instant),
});

export interface Checkpoint extends Schema.Schema.Type<typeof Checkpoint> {}

export const Coordinator = Schema.Struct({
  id: CoordinatorId,
  name: Schema.NonEmptyString,
  description: Schema.String,
  remit: Remit,
  /** The session that is this coordinator now. */
  session: Schema.optionalKey(SessionId),
  state: Schema.Literals(["active", "retired"]),
  successor: Schema.optionalKey(CoordinatorId),
  checkpoint: Schema.optionalKey(Checkpoint),
});

export interface Coordinator extends Schema.Schema.Type<typeof Coordinator> {}

/** What to route: any of these, matched in the order `route` ranks them. */
export const RouteSubject = Schema.Struct({
  work: Schema.optionalKey(WorkId),
  coordinator: Schema.optionalKey(CoordinatorId),
  repo: Schema.optionalKey(RepoSlug),
  path: Schema.optionalKey(Schema.String),
  machine: Schema.optionalKey(MachineId),
  topic: Schema.optionalKey(Schema.String),
});

export interface RouteSubject extends Schema.Schema.Type<typeof RouteSubject> {}

export const RouteRule = Schema.Literals([
  "open-work",
  "named",
  "repo",
  "repo-path",
  "owner-glob",
  "machine",
  "topic",
  "general",
]);

export type RouteRule = typeof RouteRule.Type;

export const Routed = Schema.Struct({
  coordinator: CoordinatorId,
  by: RouteRule,
});

export interface Routed extends Schema.Schema.Type<typeof Routed> {}

export const MessageKind = Schema.Literals(["handover", "fyi", "ask", "reply"]);

export type MessageKind = typeof MessageKind.Type;

export const MessageState = Schema.Literals([
  "open",
  "accepted",
  "declined",
  "bounced",
  "answered",
]);

export type MessageState = typeof MessageState.Type;

/** Coordinator talk. Each one is also a log row. */
export const Message = Schema.Struct({
  id: MessageId,
  kind: MessageKind,
  from: CoordinatorId,
  to: CoordinatorId,
  work: Schema.optionalKey(WorkId),
  body: Schema.String,
  /** Wiki pages the handover carries updates to. */
  wiki: Schema.Array(WikiPath),
  replyTo: Schema.optionalKey(MessageId),
  state: MessageState,
  declined: Schema.optionalKey(
    Schema.Struct({ by: CoordinatorId, reason: Schema.NonEmptyString }),
  ),
  read: Schema.Boolean,
  at: Instant,
});

export interface Message extends Schema.Schema.Type<typeof Message> {}

/**
 * The brief the server builds at start and after every compaction or fresh
 * session. The log is never in it; held items are current state, so the
 * coordinator's own open ones are.
 */
export const Brief = Schema.Struct({
  coordinator: Coordinator,
  others: Schema.Array(
    Schema.Struct({
      id: CoordinatorId,
      name: Schema.String,
      description: Schema.String,
    }),
  ),
  openWork: Schema.Array(WorkId),
  othersOnRepos: Schema.Array(
    Schema.Struct({ work: WorkId, coordinator: CoordinatorId, repo: RepoSlug }),
  ),
  unreadMessages: Schema.Array(Message),
  /** The coordinator's own open held items, newest first, capped. */
  held: Schema.Array(
    Schema.Struct({
      id: HeldId,
      kind: HeldKind,
      title: Schema.String,
      at: Instant,
    }),
  ),
  /**
   * How many more of the coordinator's open held items there are than
   * `held` lists, when the cap cut it (release-17: 3e).
   */
  heldMore: Schema.optionalKey(Schema.Int),
  /** The remit's wiki pages: his decisions and fresh verified facts only. */
  wiki: Schema.Array(WikiPath),
  /** The stable prompt, with Coordinator: Upkeep's "Upkeep changes; it doesn't add". */
  prompt: Schema.String,
});

export interface Brief extends Schema.Schema.Type<typeof Brief> {}

export const CoordinatorRef = Schema.Struct({ coordinator: CoordinatorId });

export interface CoordinatorRef extends Schema.Schema.Type<
  typeof CoordinatorRef
> {}

export const UpdateCoordinator = Schema.Struct({
  coordinator: CoordinatorId,
  name: Schema.optionalKey(Schema.NonEmptyString),
  description: Schema.optionalKey(Schema.String),
  remit: Schema.optionalKey(Remit),
});

export interface UpdateCoordinator extends Schema.Schema.Type<
  typeof UpdateCoordinator
> {}

export const NewCoordinator = Schema.Struct({
  id: CoordinatorId,
  name: Schema.NonEmptyString,
  description: Schema.String,
  remit: Remit,
});

export interface NewCoordinator extends Schema.Schema.Type<
  typeof NewCoordinator
> {}

export const Send = Schema.Struct({
  kind: Schema.Literals(["handover", "fyi", "ask"]),
  from: CoordinatorId,
  to: CoordinatorId,
  work: Schema.optionalKey(WorkId),
  body: Schema.NonEmptyString,
  wiki: Schema.optionalKey(Schema.Array(WikiPath)),
  /** Only for imported messages, which keep their original time. */
  at: Schema.optionalKey(Instant),
  /** The session a message comes from. A worker's message must carry it, stamped by the plugin or the CLI, for the server to check it speaks for its own coordinator; other callers need not. */
  session: Schema.optionalKey(SessionId),
});

export interface Send extends Schema.Schema.Type<typeof Send> {}

export const Reply = Schema.Struct({
  message: MessageId,
  from: CoordinatorId,
  body: Schema.NonEmptyString,
});

export interface Reply extends Schema.Schema.Type<typeof Reply> {}

export const Decline = Schema.Struct({
  message: MessageId,
  by: CoordinatorId,
  reason: Schema.NonEmptyString,
});

export interface Decline extends Schema.Schema.Type<typeof Decline> {}

export const MessageRef = Schema.Struct({ message: MessageId });

export interface MessageRef extends Schema.Schema.Type<typeof MessageRef> {}

export const MessagesOf = Schema.Struct({
  coordinator: CoordinatorId,
  unreadOnly: Schema.optionalKey(Schema.Boolean),
});

export interface MessagesOf extends Schema.Schema.Type<typeof MessagesOf> {}

export const AttachSession = Schema.Struct({
  coordinator: CoordinatorId,
  session: SessionId,
});

export interface AttachSession extends Schema.Schema.Type<
  typeof AttachSession
> {}

/**
 * Starts a fresh session for a coordinator. It starts from the coordinator's
 * saved state page; `handover` is extra text, put under it.
 */
export const FreshSession = Schema.Struct({
  coordinator: CoordinatorId,
  handover: Schema.optionalKey(Schema.NonEmptyString),
  reason: Schema.Literals(["work-done", "age", "switch", "by-hand"]),
});

export interface FreshSession extends Schema.Schema.Type<typeof FreshSession> {}

/** Asks a coordinator to save its state and start fresh at its next idle moment. */
export const CheckpointRequest = Schema.Struct({
  coordinator: CoordinatorId,
  reason: CheckpointReason,
});

export interface CheckpointRequest extends Schema.Schema.Type<
  typeof CheckpointRequest
> {}

export const Retire = Schema.Struct({
  coordinator: CoordinatorId,
  successor: CoordinatorId,
});

export interface Retire extends Schema.Schema.Type<typeof Retire> {}

export class CoordinatorNotFound extends Schema.TaggedError<CoordinatorNotFound>()(
  "CoordinatorNotFound",
  { coordinator: CoordinatorId },
) {}

export class CoordinatorExists extends Schema.TaggedError<CoordinatorExists>()(
  "CoordinatorExists",
  { coordinator: CoordinatorId },
) {}

export class CoordinatorRetired extends Schema.TaggedError<CoordinatorRetired>()(
  "CoordinatorRetired",
  { coordinator: CoordinatorId, successor: Schema.optionalKey(CoordinatorId) },
) {}

export class MessageNotFound extends Schema.TaggedError<MessageNotFound>()(
  "MessageNotFound",
  { message: MessageId },
) {}

/** A handover can be declined once; the second decline goes to General. */
export class AlreadyDeclined extends Schema.TaggedError<AlreadyDeclined>()(
  "AlreadyDeclined",
  { message: MessageId },
) {}

/**
 * Two remits claiming one thing: the same repository, an identical owner
 * glob or path, or the same machine. Overlapping globs are fine; `route`
 * ranks them.
 */
export class RemitClash extends Schema.TaggedError<RemitClash>()("RemitClash", {
  coordinator: CoordinatorId,
  other: CoordinatorId,
  entry: Schema.NonEmptyString,
}) {}

/** General can't be retired, nor a coordinator into itself, a retired one or one already retired. */
export class CannotRetire extends Schema.TaggedError<CannotRetire>()(
  "CannotRetire",
  {
    coordinator: CoordinatorId,
    reason: Schema.Literals([
      "general",
      "own-successor",
      "already-retired",
      "successor-retired",
    ]),
  },
) {}

/** A coordinator record or one of its messages, as it changes. */
export const CoordinatorChange = Schema.TaggedUnion({
  Coordinator: { coordinator: Coordinator },
  Message: { message: Message },
});

export type CoordinatorChange = typeof CoordinatorChange.Type;

/** A reply, accept or decline on a message that isn't open. */
export class MessageClosed extends Schema.TaggedError<MessageClosed>()(
  "MessageClosed",
  { message: MessageId, state: MessageState },
) {}
