/**
 * Reading and following a session's messages as `TranscriptMessage`s. A
 * read is newest first, `limit` of them before the `before` message, with
 * `next` the oldest returned when more remain. A follow starts at the moment
 * of the call: it notes the newest message, then each time OpenCode's event
 * stream says something happened (and again whenever the stream reconnects,
 * to catch what it missed) emits the messages newer than the last it sent,
 * oldest first, once. An assistant message still being written is held back
 * until it's complete, or until a later message shows it ended.
 */
import { SessionId } from "@upkeep/api/ids";
import {
  type Transcript,
  TranscriptMessage,
  type ReadTranscript,
} from "@upkeep/api/sessions/Schema";
import {
  type OpenCode,
  type SessionError,
  textOfParts,
} from "@upkeep/opencode-client/Client";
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

const pageSize = 50;
const maxPages = 100;
const decodeMessage = Schema.decodeUnknownOption(TranscriptMessage);
const decodeSession = Schema.decodeUnknownSync(SessionId);

const isText = Schema.is(Schema.Struct({ type: Schema.Literal("text") }));

const roleOf = (type: string) => {
  if (type === "user") return Option.some("user" as const);

  if (type === "assistant") return Option.some("assistant" as const);

  if (type === "system" || type === "synthetic")
    return Option.some("system" as const);

  return Option.none();
};

/** What a user message says, with a line naming the files it carried. */
const userText = (message: Wire.MessageInfo) => {
  const names = (message.files ?? []).map(
    (file) => `\`${file.name ?? file.mime ?? "file"}\``,
  );

  const text = message.text ?? "";

  if (names.length === 0) return text;

  const attached = `Attached: ${names.join(", ")}`;

  return text === "" ? attached : `${text}\n\n${attached}`;
};

/** A message as the dashboard reads it, or none for a kind it doesn't show. */
export const toTranscript = (
  message: Wire.MessageInfo,
): Option.Option<TranscriptMessage> =>
  Option.flatMap(roleOf(message.type), (role) => {
    const others = (message.content ?? []).filter((part) => !isText(part));

    return decodeMessage({
      id: message.id,
      role,
      text:
        role === "assistant" ? textOfParts(message.content) : userText(message),
      ...(others.length > 0 && { parts: others }),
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
      limit: pageSize,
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

  return {
    session: input.session,
    messages: shown,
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
    emit: settled.flatMap((message) => Option.toArray(toTranscript(message))),
    last: settled[settled.length - 1]?.id ?? last,
  };
});

/** The events that end a turn or land a message; the token deltas between them aren't worth a look. */
export const boundaryEvents = [
  "session.inbox.delivered",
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
export const follow = (
  oc: OpenCode["Service"],
  session: string,
): Stream.Stream<TranscriptMessage, SessionError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const last = yield* Ref.make(yield* newest(oc, decodeSession(session)));

      return triggers(oc, session).pipe(
        Stream.mapEffect(() =>
          Ref.get(last).pipe(
            Effect.flatMap((was) => since(oc, session, was)),
            Effect.tap((seen) => Ref.set(last, seen.last)),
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
    }),
  );
