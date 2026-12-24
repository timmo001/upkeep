/**
 * Requests from home: one small thread per light token, and one the user's own
 * pages share, between the person and a coordinator. It's the server's own record,
 * never a view of that session, so nobody reads another's conversation.
 */
import { Schema } from "effect";
import { RequestFile, RequestFileId } from "../files.ts";
import { CoordinatorId, Instant, RequestId, WorkId } from "../ids.ts";
import { Person } from "../infra/Schema.ts";

/** A short next reply their chat offers as a button: one line. */
const Suggestion = Schema.String.check(
  Schema.isPattern(/^.*\S.*$/),
  Schema.isMaxLength(80),
);

/** Where a request was spoken: the speaker, its room and the Assist conversation. */
const Spoken = {
  satellite: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^assist_satellite\.[a-z0-9_]+$/)),
  ),
  area: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^.*\S.*$/), Schema.isMaxLength(100)),
  ),
  conversation: Schema.optionalKey(
    Schema.NonEmptyString.check(Schema.isMaxLength(200)),
  ),
};

export const StatusKind = Schema.Literals([
  "queued",
  "working",
  "waiting",
  "done",
  "problem",
]);

export type StatusKind = typeof StatusKind.Type;

/** Where an open message has got to, in words the server picks from a fixed list. */
export const MessageStatus = Schema.Struct({
  kind: StatusKind,
  text: Schema.NonEmptyString,
});

export interface MessageStatus extends Schema.Schema.Type<
  typeof MessageStatus
> {}

export const Message = Schema.Struct({
  id: RequestId,
  /** The token whose thread it is, or `owner` for the one the user's pages share. */
  thread: Schema.NonEmptyString,
  from: Schema.Literals(["person", "general"]),
  /**
   * The coordinator that wrote a reply. `from` stays `general` for every reply,
   * whoever wrote it, so clients that predate this still read one.
   */
  coordinator: Schema.optionalKey(CoordinatorId),
  text: Schema.String,
  at: Instant,
  work: Schema.optionalKey(WorkId),
  suggestions: Schema.optionalKey(Schema.Array(Suggestion)),
  /** The request a reply answers. */
  replyTo: Schema.optionalKey(RequestId),
  /** A reply that only says it's being looked at: the answer follows. */
  interim: Schema.optionalKey(Schema.Boolean),
  files: Schema.optionalKey(Schema.Array(RequestFile)),
  /**
   * A reply in plain words, for a speaker to say: present when they differ
   * from `text`.
   */
  spoken: Schema.optionalKey(Schema.String),
  /** Only on a person's message that's still open: it can change, and the message is then sent again. */
  status: Schema.optionalKey(MessageStatus),
  ...Spoken,
});

export interface Message extends Schema.Schema.Type<typeof Message> {}

/** The thread to read: the caller's own when left out. A light caller reads no other. */
export const Thread = Schema.Struct({
  thread: Schema.optionalKey(Schema.NonEmptyString),
});

export interface Thread extends Schema.Schema.Type<typeof Thread> {}

export const Send = Schema.Struct({
  /** Empty only when files come with it. */
  text: Schema.String.check(Schema.isMaxLength(4000)),
  /** Files already sent to `requestFilesPath` (`files.ts`), to go with these words. */
  files: Schema.optionalKey(Schema.Array(RequestFileId)),
  ...Spoken,
}).check(
  Schema.makeFilter((send) =>
    /\S/.test(send.text) || (send.files ?? []).length > 0
      ? undefined
      : "Say something, or attach a file",
  ),
);

export interface Send extends Schema.Schema.Type<typeof Send> {}

export const Reply = Schema.Struct({
  /** The id of the message being answered, from its envelope. */
  request: RequestId,
  /** Empty only when files come with it. */
  text: Schema.String.check(Schema.isMaxLength(4000)),
  /**
   * Files to show with the reply: upload ids. The command line and the tool
   * also take paths on their own machine, upload them and send the ids.
   */
  files: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** What speakers say and phones show instead of `text`'s plain words. */
  spoken: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(4000)),
  ),
  work: Schema.optionalKey(WorkId),
  /** `false` marks a note that you're looking: it isn't announced, though a speaker still waiting says it. */
  announce: Schema.optionalKey(Schema.Boolean),
  /** What they might say next, such as the answers to your question. */
  suggestions: Schema.optionalKey(
    Schema.Array(Suggestion).check(Schema.isMaxLength(4)),
  ),
})
  .check(
    Schema.makeFilter((reply) =>
      /\S/.test(reply.text) || (reply.files ?? []).length > 0
        ? undefined
        : "Say something, or attach a file",
    ),
  )
  .annotate({
    description:
      "Answers a request from home or the user's message from the simple page, in plain words. It shows in their chat and is pushed to their phones. A light user's is also announced on the speakers when they're home in the daytime, and for a request spoken to a speaker, that speaker says the answer instead. suggestions are up to 4 short next replies, in their words, offered as buttons in their chat. files are full paths on this machine (or upload ids) of what goes with the reply: pictures show in their chat, other files download, and text may then be empty",
  });

export interface Reply extends Schema.Schema.Type<typeof Reply> {}

/** What happened to a reply beyond their chat, so the coordinator can say so. */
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

/**
 * Nothing was kept, so send it again: the coordinator couldn't be reached, or, when
 * `refused` says so, the files couldn't go, for a request or for a message to
 * a session. Their uploads are still there.
 */
export class NotDelivered extends Schema.TaggedError<NotDelivered>()(
  "NotDelivered",
  {
    message: Schema.String,
    refused: Schema.optionalKey(Schema.Literals(["no-file", "too-big"])),
  },
) {}
