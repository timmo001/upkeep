/**
 * Requests from home: one small thread per light token, between the person
 * and General. It's the server's own record, never a view of General's
 * session, so nobody reads another's conversation.
 */
import { Schema } from "effect";
import { Instant, RequestId, WorkId } from "../ids.ts";
import { Person } from "../infra/Schema.ts";

/**
 * Where a page's files go, over plain HTTP since they're too big for a message
 * on the socket: `POST ?name=` with the file as the body, and `GET /<id>`.
 */
export const requestFilesPath = "/api/requests/files";

/** The types shown as pictures; every other file is downloaded. */
export const pictureTypes: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

/** A file's id, as the store makes them; anything else never names a file. */
export const RequestFileId = Schema.String.check(
  Schema.isPattern(/^file_[0-9A-Z]{26}$/),
);

export const RequestFile = Schema.Struct({
  id: RequestFileId,
  name: Schema.NonEmptyString,
  mime: Schema.NonEmptyString,
  bytes: Schema.Int,
});

export interface RequestFile extends Schema.Schema.Type<typeof RequestFile> {}

const Text = Schema.String.check(
  Schema.isPattern(/\S/),
  Schema.isMaxLength(4000),
);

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

export const Message = Schema.Struct({
  id: RequestId,
  /** The token whose thread it is. */
  thread: Schema.NonEmptyString,
  from: Schema.Literals(["person", "general"]),
  text: Schema.String,
  at: Instant,
  work: Schema.optionalKey(WorkId),
  suggestions: Schema.optionalKey(Schema.Array(Suggestion)),
  /** The request a reply answers. */
  replyTo: Schema.optionalKey(RequestId),
  /** A reply that only says General is looking: the answer follows. */
  interim: Schema.optionalKey(Schema.Boolean),
  files: Schema.optionalKey(Schema.Array(RequestFile)),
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
  /** Files already sent to `requestFilesPath`, to go with these words. */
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
  text: Text,
  work: Schema.optionalKey(WorkId),
  /** `false` marks a note that you're looking: it isn't announced, though a speaker still waiting says it. */
  announce: Schema.optionalKey(Schema.Boolean),
  /** What they might say next, such as the answers to your question. */
  suggestions: Schema.optionalKey(
    Schema.Array(Suggestion).check(Schema.isMaxLength(4)),
  ),
}).annotate({
  description:
    "Answers a light user's request from home, in plain words. It shows in their chat, is pushed to their phone and, when they're home in the daytime, announced on the speakers. For a request spoken to a speaker, that speaker says the answer instead. suggestions are up to 4 short next replies, in their words, offered as buttons in their chat",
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

/**
 * Nothing was kept, so send it again: General couldn't be reached, or, when
 * `refused` says so, the files couldn't go. Their uploads are still there.
 */
export class NotDelivered extends Schema.TaggedError<NotDelivered>()(
  "NotDelivered",
  {
    message: Schema.String,
    refused: Schema.optionalKey(Schema.Literals(["no-file", "too-big"])),
  },
) {}
