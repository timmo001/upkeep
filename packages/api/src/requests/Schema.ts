/**
 * Requests from home: one small thread per light token, between the person
 * and General. It's the server's own record, never a view of General's
 * session, so nobody reads another's conversation.
 */
import { Schema } from "effect";
import { Instant, RequestId, WorkId } from "../ids.ts";
import { Person } from "../infra/Schema.ts";

const Text = Schema.String.check(
  Schema.isPattern(/\S/),
  Schema.isMaxLength(4000),
);

/** A short next reply their chat offers as a button: one line. */
const Suggestion = Schema.String.check(
  Schema.isPattern(/^.*\S.*$/),
  Schema.isMaxLength(80),
);

export const Message = Schema.Struct({
  id: RequestId,
  /** The token whose thread it is. */
  thread: Schema.NonEmptyString,
  from: Schema.Literals(["person", "general"]),
  text: Schema.String,
  at: Instant,
  work: Schema.optionalKey(WorkId),
  suggestions: Schema.optionalKey(Schema.Array(Suggestion)),
});

export interface Message extends Schema.Schema.Type<typeof Message> {}

/** The thread to read: the caller's own when left out. A light caller reads no other. */
export const Thread = Schema.Struct({
  thread: Schema.optionalKey(Schema.NonEmptyString),
});

export interface Thread extends Schema.Schema.Type<typeof Thread> {}

export const Send = Schema.Struct({ text: Text });

export interface Send extends Schema.Schema.Type<typeof Send> {}

export const Reply = Schema.Struct({
  /** The id of the message being answered, from its envelope. */
  request: RequestId,
  text: Text,
  work: Schema.optionalKey(WorkId),
  /** `false` keeps this one off the speakers, such as a note that you're looking. */
  announce: Schema.optionalKey(Schema.Boolean),
  /** What they might say next, such as the answers to your question. */
  suggestions: Schema.optionalKey(
    Schema.Array(Suggestion).check(Schema.isMaxLength(4)),
  ),
}).annotate({
  description:
    "Answers a light user's request from home, in plain words. It shows in their chat, is pushed to their phone and, when they're home in the daytime, announced on the speakers. suggestions are up to 4 short next replies, in their words, offered as buttons in their chat",
});

export interface Reply extends Schema.Schema.Type<typeof Reply> {}

/** What happened to a reply beyond their chat, so General can say so. */
export const Replied = Schema.Struct({
  message: Message,
  /** How many of their phones it was pushed to. */
  phones: Schema.Int,
  announced: Schema.Literals([
    "announced",
    "not-asked",
    "no-person",
    "no-speaker",
    "night",
    "away",
    "failed",
  ]),
});

export interface Replied extends Schema.Schema.Type<typeof Replied> {}

export const Named = Schema.Struct({
  entity: Schema.NonEmptyString,
  name: Schema.String,
});

export interface Named extends Schema.Schema.Type<typeof Named> {}

/** What Settings picks from: Home Assistant's people and satellites. */
export const Home = Schema.Struct({
  people: Schema.Array(Schema.Struct({ entity: Person, name: Schema.String })),
  speakers: Schema.Array(Named),
});

export interface Home extends Schema.Schema.Type<typeof Home> {}

export class RequestNotFound extends Schema.TaggedError<RequestNotFound>()(
  "RequestNotFound",
  { request: RequestId },
) {}

/** General couldn't be reached, so nothing was kept: send it again. */
export class NotDelivered extends Schema.TaggedError<NotDelivered>()(
  "NotDelivered",
  { message: Schema.String },
) {}
