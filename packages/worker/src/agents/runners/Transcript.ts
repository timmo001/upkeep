/**
 * Reading and following a session's messages as `TranscriptMessage`s. A
 * read is newest first, `limit` of them before the `before` message, with
 * `next` the oldest returned when more remain. A follow starts at the moment
 * of the call: it notes the newest message, then each time OpenCode's event
 * stream says something happened (and again whenever the stream reconnects,
 * to catch what it missed) emits the messages newer than the last it sent,
 * oldest first, once. An assistant message still being written is held back
 * until it's complete, or until a later message shows it ended. With `live`,
 * its text is also sent as it is written, as rewrites under its id.
 */
import { SessionId } from "@upkeep/api/ids";
import {
  type ImagePart,
  type Transcript,
  TranscriptMessage,
  type ReadTranscript,
} from "@upkeep/api/sessions/Schema";
import {
  type OpenCode,
  type SessionError,
  textOfParts,
} from "@upkeep/opencode-client/Client";
import { noticeLabel } from "@upkeep/opencode-client/Schema";
import type * as Wire from "@upkeep/opencode-client/Schema";
import {
  DateTime,
  Effect,
  Option,
  Ref,
  Schedule,
  Schema,
  Stream,
} from "effect";
import * as Delta from "./Delta.ts";
import { splitFiles } from "./Attachments.ts";

const pageSize = 50;
const maxPages = 100;
const decodeMessage = Schema.decodeUnknownOption(TranscriptMessage);
const decodeSession = Schema.decodeUnknownSync(SessionId);

const isText = Schema.is(Schema.Struct({ type: Schema.Literal("text") }));

const isSubagent = Schema.is(
  Schema.Struct({
    type: Schema.Literal("tool"),
    name: Schema.Literal("subagent"),
    state: Schema.Struct({
      metadata: Schema.Struct({ sessionID: SessionId }),
    }),
  }),
);

/** The sessions a message's subagent calls started, in order, each once. */
const childrenOf = (parts: ReadonlyArray<Schema.Json>) => [
  ...new Set(
    parts.flatMap((part) =>
      isSubagent(part) ? [part.state.metadata.sessionID] : [],
    ),
  ),
];

const roleOf = (type: string) => {
  if (type === "user") return Option.some("user" as const);

  if (type === "assistant") return Option.some("assistant" as const);

  if (type === "system" || type === "synthetic")
    return Option.some("system" as const);

  return Option.none();
};

/** The biggest image, in base64 characters, a message carries to the dashboard; a bigger one is only named. */
const maxImageData = 1_500_000;

/** Where `Attachments.ts` puts a message's files, so OpenCode's copy of one is told apart. */
const listed = /\/upkeep\/attachments\/file_[0-9A-Z]{26}\//;

type WireFile = NonNullable<Wire.MessageInfo["files"]>[number];

/** The image a file is, when its bytes came with it and it isn't too big to send. */
const imageOf = (file: WireFile, text: string): Option.Option<ImagePart> => {
  const { data, mime, mention } = file;

  if (
    data === undefined ||
    data === null ||
    data === "" ||
    data.length > maxImageData ||
    mime === undefined ||
    mime === null ||
    !mime.startsWith("image/")
  )
    return Option.none();

  const found =
    mention !== undefined &&
    mention !== null &&
    text.slice(mention.start, mention.end) === mention.text;

  return Option.some({
    type: "image",
    mime,
    name: file.name ?? "image",
    data,
    ...(found && { mention: { start: mention.start, end: mention.end } }),
  });
};

/** A user's files that aren't the ones their message lists: those are shown from the server. */
const otherFiles = (message: Wire.MessageInfo) =>
  (message.files ?? []).filter((file) => !listed.test(file.source?.uri ?? ""));

/** What a user message says, with a line naming the files it carried that neither its images nor its listed files show. */
const userText = (message: Wire.MessageInfo, text: string) => {
  const names = otherFiles(message)
    .filter((file) => Option.isNone(imageOf(file, text)))
    .map((file) => `\`${file.name ?? file.mime ?? "file"}\``);

  if (names.length === 0) return text;

  const attached = `Attached: ${names.join(", ")}`;

  return text === "" ? attached : `${text}\n\n${attached}`;
};

/** A user message's images, in the order it carried them. */
const userImages = (message: Wire.MessageInfo) =>
  otherFiles(message).flatMap((file) =>
    Option.toArray(imageOf(file, message.text ?? "")),
  );

/** A message as the dashboard reads it, or none for a kind it doesn't show. */
export const toTranscript = (
  message: Wire.MessageInfo,
): Option.Option<TranscriptMessage> =>
  Option.flatMap(roleOf(message.type), (role) => {
    const content = (message.content ?? []).filter((part) => !isText(part));
    const said = splitFiles(role === "user" ? (message.text ?? "") : "");

    const others: ReadonlyArray<Schema.Json> =
      role === "user"
        ? [...content, ...userImages(message), ...said.files]
        : content;

    const children = childrenOf(others);

    return decodeMessage({
      id: message.id,
      role,
      text:
        role === "assistant"
          ? textOfParts(message.content)
          : userText(
              message,
              role === "user" ? said.text : (message.text ?? ""),
            ),
      ...(others.length > 0 && { parts: others }),
      ...(children.length > 0 && { children }),
      ...(role === "user" &&
        message.skills?.length && { skills: message.skills }),
      ...(role === "assistant" &&
        message.model !== undefined && {
          model: `${message.model.providerID}/${message.model.id}`,
        }),
      // A turn someone stopped isn't a failure
      ...(message.error !== undefined &&
        message.error.type !== "aborted" && { error: message.error }),
      at: DateTime.formatIso(DateTime.makeUnsafe(message.time.created)),
    });
  });

const clamp = (limit: number) => Math.min(Math.max(limit, 1), 200);

/** The messages newest first, `limit` of them before `before`. */
export const read = Effect.fn("Transcript.read")(function* (
  oc: OpenCode["Service"],
  input: ReadTranscript,
): Effect.fn.Return<Transcript, SessionError> {
  const limit = clamp(input.limit);
  const found: Array<TranscriptMessage> = [];
  let passed = input.before === undefined;
  let cursor: string | undefined;

  for (let pages = 0; pages < maxPages && found.length <= limit; pages++) {
    const page = yield* oc.messages(input.session, {
      order: "desc",
      // Little more than what's asked for, with room for the kinds not shown
      limit:
        pages === 0 && input.before === undefined
          ? Math.min(2 * limit + 2, pageSize)
          : pageSize,
      cursor,
    });

    for (const message of page.messages) {
      if (!passed) {
        passed = message.id === input.before;
        continue;
      }

      const shown = toTranscript(message);

      if (Option.isSome(shown)) found.push(shown.value);
    }

    cursor = page.next;

    if (cursor === undefined || page.messages.length === 0) break;
  }

  const shown = found.slice(0, limit);
  const oldest = shown[shown.length - 1];

  // Ahead of the newest page only, and outside what it pages by
  const waiting =
    input.before === undefined
      ? (yield* waitingNotices(oc, input.session)).reverse()
      : [];

  return {
    session: input.session,
    messages: [...waiting, ...shown],
    ...(found.length > limit && oldest !== undefined && { next: oldest.id }),
  };
});

/** The newest message's id, or none while the session has no message. */
const newest = (oc: OpenCode["Service"], session: string) =>
  oc
    .messages(session, { order: "desc", limit: 1 })
    .pipe(Effect.map((page) => page.messages[0]?.id));

/** What landed after `last`, oldest first, holding back the newest when it's still being written. */
const since = Effect.fnUntraced(function* (
  oc: OpenCode["Service"],
  session: string,
  last: string | undefined,
  told: ReadonlySet<string>,
): Effect.fn.Return<
  {
    readonly emit: ReadonlyArray<TranscriptMessage>;
    readonly last: string | undefined;
  },
  SessionError
> {
  const fresh: Array<Wire.MessageInfo> = [];
  let cursor: string | undefined;
  let reached = false;

  for (let pages = 0; pages < maxPages && !reached; pages++) {
    const page = yield* oc.messages(session, {
      order: "desc",
      limit: pageSize,
      cursor,
    });

    for (const message of page.messages) {
      if (message.id === last) {
        reached = true;
        break;
      }

      fresh.push(message);
    }

    cursor = page.next;

    if (cursor === undefined || page.messages.length === 0) break;
  }

  const ordered = fresh.reverse();
  const tip = ordered[ordered.length - 1];

  const settled =
    tip !== undefined &&
    tip.type === "assistant" &&
    tip.time.completed === undefined
      ? ordered.slice(0, -1)
      : ordered;

  return {
    emit: [
      ...settled.flatMap((message) => Option.toArray(toTranscript(message))),
      ...(yield* waitingNotices(oc, session)).filter(
        (notice) => !told.has(notice.id),
      ),
    ],
    last: settled[settled.length - 1]?.id ?? last,
  };
});

/**
 * Upkeep's notices still in the session's inbox, oldest first: one posted to
 * a stopped session without waking it shows before its agent reads it.
 */
const waitingNotices = (oc: OpenCode["Service"], session: string) =>
  oc.inbox(session).pipe(
    Effect.map((items) =>
      items.flatMap((item) =>
        item.type === "synthetic" &&
        item.payload?.description === noticeLabel &&
        item.time !== undefined
          ? Option.toArray(
              toTranscript({
                id: item.id,
                type: "synthetic",
                text: item.payload.text ?? "",
                time: item.time,
              }),
            )
          : [],
      ),
    ),
  );

/** The events that end a turn or land a message; the token deltas between them aren't worth a look. */
export const boundaryEvents = [
  "session.inbox.delivered",
  "session.inbox.enqueued",
  "session.step.ended",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.synthetic",
  "session.idle",
] as const;

/** Each boundary event on the session's stream is a reason to look; so is every reconnect. */
const triggers = (oc: OpenCode["Service"], session: string) =>
  oc
    .events(session, boundaryEvents)
    .pipe(
      Stream.retry(
        Schedule.min([
          Schedule.exponential("1 second"),
          Schedule.spaced("30 seconds"),
        ]),
      ),
      Stream.repeat(Schedule.spaced("1 second")),
    );

/** New messages as they land, from the moment of the call. */
const landed = (
  oc: OpenCode["Service"],
  session: string,
  last: Ref.Ref<string | undefined>,
): Stream.Stream<TranscriptMessage, SessionError> => {
  // Notices sent while still waiting, so each goes out once
  const told = new Set<string>();

  return triggers(oc, session).pipe(
    Stream.mapEffect(() =>
      Ref.get(last).pipe(
        Effect.flatMap((was) => since(oc, session, was, told)),
        Effect.tap((seen) => Ref.set(last, seen.last)),
        Effect.tap((seen) =>
          Effect.sync(() => {
            for (const message of seen.emit)
              if (message.role === "system") told.add(message.id);
          }),
        ),
        Effect.map((seen) => seen.emit),
        Effect.catchTags({
          OpenCodeUnavailable: () =>
            Effect.succeed<ReadonlyArray<TranscriptMessage>>([]),
          OpenCodeRejected: () =>
            Effect.succeed<ReadonlyArray<TranscriptMessage>>([]),
        }),
      ),
    ),
    Stream.flattenIterable,
    Stream.mapError((error): SessionError => error),
  );
};

/** How often a reply being written is sent again, at most. */
export const rewriteEvery = "200 millis";

/**
 * A reply as it is written: each batch of text events (a window of
 * `rewriteEvery`) leaves one rewrite per message it touched, under the
 * message's own id, holding the text so far. A message whose complete form
 * has gone out (`settled`) is left to it and forgotten.
 */
const writing = (
  oc: OpenCode["Service"],
  session: string,
  settled: Set<string>,
): Stream.Stream<TranscriptMessage, SessionError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const assembly = yield* Ref.make<Delta.Assembly>(Delta.empty);
      const born = new Map<string, DateTime.DateTime>();

      return oc.events(session, Delta.textEvents).pipe(
        Stream.retry(
          Schedule.min([
            Schedule.exponential("1 second"),
            Schedule.spaced("30 seconds"),
          ]),
        ),
        Stream.repeat(Schedule.spaced("1 second")),
        Stream.groupedWithin(64, rewriteEvery),
        Stream.mapEffect((batch) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const before = yield* Ref.get(assembly);
            const touched = new Set<string>();

            const after = batch.reduce((state, event) => {
              const next = Delta.apply(state, event);

              if (next.message !== undefined) {
                touched.add(next.message);

                if (!born.has(next.message)) born.set(next.message, now);
              }

              return next.state;
            }, before);

            const open = [...touched].filter((id) => !settled.has(id));

            yield* Ref.set(
              assembly,
              [...touched]
                .filter((id) => settled.has(id))
                .reduce(Delta.forget, after),
            );

            for (const id of touched) if (settled.has(id)) born.delete(id);

            return open.flatMap((id) => {
              const text = Delta.textOf(after, id);

              return text === ""
                ? []
                : Option.toArray(
                    decodeMessage({
                      id,
                      role: "assistant",
                      text,
                      at: DateTime.formatIso(born.get(id) ?? now),
                    }),
                  );
            });
          }),
        ),
        Stream.flattenIterable,
        Stream.mapError((error): SessionError => error),
      );
    }),
  );

/**
 * New messages as they land, from the moment of the call. With `live`, a
 * reply is also sent as it is written: rewrites of its message under its id,
 * until the complete message replaces them. Without it no text event is
 * asked for.
 */
export const follow = (
  oc: OpenCode["Service"],
  session: string,
  live = false,
): Stream.Stream<TranscriptMessage, SessionError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const last = yield* Ref.make(yield* newest(oc, decodeSession(session)));
      const settled = new Set<string>();

      const complete = landed(oc, session, last).pipe(
        Stream.tap((message) => Effect.sync(() => settled.add(message.id))),
      );

      return live
        ? Stream.merge(complete, writing(oc, session, settled))
        : complete;
    }),
  );
