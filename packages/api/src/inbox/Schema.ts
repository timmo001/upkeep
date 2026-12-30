/**
 * The Inbox's shapes: the one Plannotator client. A door is one machine's
 * Inbox; threads are linked to work, not mirrored. Replies route both ways:
 * to the session that asked, and to Held when they answer a question that
 * came from Decisions, where the first answer stands.
 */
import { Schema } from "effect";
import {
  CoordinatorId,
  HeldId,
  InboxMessageId,
  InboxThreadId,
  Instant,
  MachineId,
  SessionId,
  WorkId,
} from "../ids.ts";

/** One machine's Plannotator Inbox. */
export const Door = Schema.Struct({
  machine: MachineId,
  /** The one Upkeep sends through; the others are read for replies. */
  primary: Schema.Boolean,
  reachable: Schema.Boolean,
});

export interface Door extends Schema.Schema.Type<typeof Door> {}

export const DoorRef = Schema.Struct({ machine: MachineId });

export interface DoorRef extends Schema.Schema.Type<typeof DoorRef> {}

/** No worker on that machine has a door. */
export class DoorNotFound extends Schema.TaggedError<DoorNotFound>()(
  "DoorNotFound",
  { machine: MachineId },
) {}

export const Thread = Schema.Struct({
  id: InboxThreadId,
  subject: Schema.String,
  coordinator: Schema.optionalKey(CoordinatorId),
  work: Schema.optionalKey(WorkId),
  session: Schema.optionalKey(SessionId),
  door: MachineId,
});

export interface Thread extends Schema.Schema.Type<typeof Thread> {}

const sendFields = {
  replyTo: Schema.optionalKey(InboxMessageId),
  body: Schema.NonEmptyString,
  coordinator: Schema.optionalKey(CoordinatorId),
  work: Schema.optionalKey(WorkId),
  session: Schema.optionalKey(SessionId),
  /** The held item this message asks, so its answer reaches Held. */
  held: Schema.optionalKey(HeldId),
  /** Who the message is from, as the Inbox shows it. */
  agentName: Schema.optionalKey(Schema.NonEmptyString),
  /** A send repeated with the same key posts once. */
  key: Schema.optionalKey(Schema.NonEmptyString),
  /** A Groundwork page attached to the message, made from this Markdown on the door's machine. */
  page: Schema.optionalKey(
    Schema.Struct({
      name: Schema.String.check(
        Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*\.html$/),
      ),
      title: Schema.NonEmptyString,
      markdown: Schema.String,
    }),
  ),
};

/** A new thread with a subject, or a reply into a thread: always one of them. */
export const Send = Schema.Union([
  Schema.Struct({
    subject: Schema.NonEmptyString,
    /** Reply in the newest thread with exactly this subject; one is started only without it. */
    standing: Schema.optionalKey(Schema.Boolean),
    ...sendFields,
  }),
  Schema.Struct({ thread: InboxThreadId, ...sendFields }),
]);

export type Send = typeof Send.Type;

export const Sent = Schema.Struct({
  thread: InboxThreadId,
  message: InboxMessageId,
});

export interface Sent extends Schema.Schema.Type<typeof Sent> {}

/** The last part of the answer key of a verdict on a guided review. */
export const verdictKey = "verdict";

/**
 * A reply he wrote, as a worker's door watcher reads it. `session` is the
 * Upkeep session on that machine that posted in the thread through the
 * Inbox's own tool rather than Upkeep's, so the thread's replies can reach
 * it, or its owner when it has ended. `asker` is the session that wrote the
 * one message the reply is about (the review it gives a verdict on, the
 * question it answers, or the message it replies to), as the Inbox names it,
 * so it may be one Upkeep doesn't know.
 */
export const IncomingReply = Schema.Struct({
  door: MachineId,
  thread: InboxThreadId,
  message: InboxMessageId,
  inReplyTo: Schema.optionalKey(InboxMessageId),
  session: Schema.optionalKey(SessionId),
  asker: Schema.optionalKey(SessionId),
  text: Schema.String,
  /**
   * Answers to question cards: question key to choice or text, where a
   * picked choice may be followed by the note written with it, after a blank
   * line. A verdict on a guided review is keyed `<review message>/verdict`
   * (`verdictKey`) and is `approved` or `changes_requested`.
   */
  answers: Schema.Record(Schema.String, Schema.String),
  at: Instant,
});

export interface IncomingReply extends Schema.Schema.Type<
  typeof IncomingReply
> {}

/** Where a reply went. A reply is delivered once, never twice. */
export const Routed = Schema.TaggedUnion({
  Session: { session: SessionId },
  Held: { held: HeldId },
  Coordinator: { coordinator: CoordinatorId },
  Duplicate: { message: InboxMessageId },
});

export type Routed = typeof Routed.Type;

/**
 * Replies the Upkeep this one replaced had already handled, marked at the
 * switch so a door that shows one again routes it as a `Duplicate`.
 */
export const MarkHandled = Schema.Struct({
  messages: Schema.Array(InboxMessageId),
});

export interface MarkHandled extends Schema.Schema.Type<typeof MarkHandled> {}

/** How many of the replies were newly marked; one already routed or marked isn't counted. */
export const Marked = Schema.Struct({ marked: Schema.Int });

export interface Marked extends Schema.Schema.Type<typeof Marked> {}

export const SendHeld = Schema.Struct({ held: HeldId });

export interface SendHeld extends Schema.Schema.Type<typeof SendHeld> {}

export const Withdraw = Schema.Struct({
  thread: InboxThreadId,
  message: InboxMessageId,
  reason: Schema.String,
  /**
   * Also archive the Inbox thread when the message was its last open one
   * (release-17: 3d).
   */
  archive: Schema.optionalKey(Schema.Boolean),
  /**
   * The permission cards of a thread of other work, given when the message
   * was the last open one: the thread is marked read, and stays, if nothing
   * else in it is new to him.
   */
  read: Schema.optionalKey(Schema.Array(InboxMessageId)),
});

export interface Withdraw extends Schema.Schema.Type<typeof Withdraw> {}

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** A thread with something waiting on the user, as a door's Inbox lists it. */
export const WaitingThread = Schema.Struct({
  thread: InboxThreadId,
  /** The computer whose Inbox holds it, this door's or one linked to it, by the name the Inbox gives it. */
  computer: Schema.String,
  project: Schema.String,
  title: Schema.String,
  /** Questions and action items open or answered but not sent; 0 when it waits for something else, such as a plan. */
  questions: count,
  /** An agent stopped on it. */
  stopped: Schema.Boolean,
  since: Instant,
});

export interface WaitingThread extends Schema.Schema.Type<
  typeof WaitingThread
> {}

/** Everything waiting on the user as one door's Inbox listed it just now, its linked computers' threads too. */
export const ReportWaiting = Schema.Struct({
  door: MachineId,
  threads: Schema.Array(WaitingThread),
  /** Every finished thread it lists. Sent every few minutes, not every time. */
  resolved: Schema.optionalKey(
    Schema.Array(Schema.Struct({ thread: InboxThreadId, at: Instant })),
  ),
});

export interface ReportWaiting extends Schema.Schema.Type<
  typeof ReportWaiting
> {}

export const WaitingItem = Schema.Struct({
  ...WaitingThread.fields,
  /** How many it counts as: one for each question, or one for the thread. */
  count,
  /** How many of those are cards Upkeep posted: Decisions counts what they ask, or did when the list was made. */
  decisions: count,
  work: Schema.optionalKey(WorkId),
});

export interface WaitingItem extends Schema.Schema.Type<typeof WaitingItem> {}

/** The last list a door sent, or `Unknown` with none from the last two minutes: never an empty list for that. */
export const Waiting = Schema.TaggedUnion({
  Unknown: {},
  Known: {
    door: MachineId,
    at: Instant,
    threads: Schema.Array(WaitingItem),
  },
});

export type Waiting = typeof Waiting.Type;

export const ThreadFilter = Schema.Struct({
  coordinator: Schema.optionalKey(CoordinatorId),
  work: Schema.optionalKey(WorkId),
  /**
   * From a door's worker: what a read of its Inbox gave as a thread's address,
   * so cards can link there. An older server ignores it.
   */
  answeredAt: Schema.optionalKey(
    Schema.Struct({ door: MachineId, url: Schema.String }),
  ),
});

export interface ThreadFilter extends Schema.Schema.Type<typeof ThreadFilter> {}

export class InboxUnreachable extends Schema.TaggedError<InboxUnreachable>()(
  "InboxUnreachable",
  {
    door: Schema.optionalKey(MachineId),
    message: Schema.String,
    /** The door answered: the thread a send was for isn't in its Inbox. */
    threadMissing: Schema.optionalKey(Schema.Boolean),
  },
) {}

export class ThreadNotFound extends Schema.TaggedError<ThreadNotFound>()(
  "ThreadNotFound",
  { thread: InboxThreadId },
) {}
