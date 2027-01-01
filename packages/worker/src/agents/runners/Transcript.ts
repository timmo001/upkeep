/**
 * Reading and following a session's messages as `TranscriptMessage`s. A
 * read is newest first, `limit` of them before the `before` message, with
 * `next` the oldest returned when more remain. A follow keeps a mark, the
 * newest message with nothing unfinished at or before it, and each time
 * OpenCode's event stream says something happened (and again whenever the
 * stream reconnects, to catch what it missed) reads what came after the mark
 * and emits, oldest first, each message that differs from what it last
 * sent. A reply still being written goes out as it stands, marked
 * `unfinished`, and again once it changes. With `live`, its text is also sent
 * as it is written, as rewrites under its id.
 */
import { SessionId } from "@upkeep/api/ids";
import {
  AfterNotFound,
  type ImagePart,
  MessageNotFound,
  type ReadMessage,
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
  Equal,
  Option,
  Predicate,
  Schedule,
  Schema,
  Stream,
} from "effect";
import * as Delta from "./Delta.ts";
import { splitFiles } from "./Attachments.ts";
import { brief } from "./Brief.ts";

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

/**
 * Only a later reply shows that one still open has ended: a user's message
 * can land while one is being written.
 */
const isReply = (message: Wire.MessageInfo) => message.type === "assistant";

/** Still being written; `later` is whether a reply follows it. */
const isUnfinished = (message: Wire.MessageInfo, later: boolean) =>
  message.type === "assistant" &&
  message.time.completed === undefined &&
  !later;

/**
 * Won't change again, so a follow needn't read it again. A failed reply may
 * be tried again under its id until another reply follows it.
 */
const isFinal = (message: Wire.MessageInfo, later: boolean) =>
  message.type !== "assistant" ||
  later ||
  (message.time.completed !== undefined && message.error === undefined);

/** A message as `toTranscript` reads it, marked when it's unfinished. */
const shownAs = (
  message: Wire.MessageInfo,
  later: boolean,
): Option.Option<TranscriptMessage> =>
  isUnfinished(message, later)
    ? Option.map(toTranscript(message), (shown) =>
        Object.assign({}, shown, { unfinished: true as const }),
      )
    : toTranscript(message);

const clamp = (limit: number) => Math.min(Math.max(limit, 1), 200);

/** The messages newest first, `limit` of them before `before`. */
export const read = Effect.fn("Transcript.read")(function* (
  oc: OpenCode["Service"],
  input: ReadTranscript,
): Effect.fn.Return<Transcript, SessionError> {
  const limit = clamp(input.limit);
  const found: Array<TranscriptMessage> = [];
  let passed = input.before === undefined;
  let later = false;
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
      const shown = passed ? shownAs(message, later) : Option.none();

      later ||= isReply(message);
      passed ||= message.id === input.before;

      if (Option.isSome(shown)) found.push(shown.value);
    }

    cursor = page.next;

    if (cursor === undefined || page.messages.length === 0) break;
  }

  const page = found.slice(0, limit);
  const shown = input.brief === true ? page.map(brief) : page;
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

/** One message whole, marked when it's unfinished. */
export const one = Effect.fn("Transcript.one")(function* (
  oc: OpenCode["Service"],
  input: ReadMessage,
): Effect.fn.Return<TranscriptMessage, SessionError | MessageNotFound> {
  const message = yield* oc.message(input.session, input.message).pipe(
    // OpenCode's 404 says the same for a message it lacks as for a session
    Effect.catchTag("SessionGone", () =>
      Effect.andThen(
        oc.get(input.session),
        Effect.fail(new MessageNotFound(input)),
      ),
    ),
  );

  // Only one still open needs to know whether a reply followed it
  const later =
    isUnfinished(message, false) &&
    !(yield* newer(oc, input.session, message.id)).fresh.some(
      (each) => each.message.id === message.id && !each.later,
    );

  const shown = shownAs(message, later);

  if (Option.isNone(shown)) return yield* new MessageNotFound(input);

  return shown.value;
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

/** The events that end a turn, land a message or finish a piece of text; the token deltas between them aren't worth a look. */
export const boundaryEvents = [
  "session.inbox.delivered",
  "session.inbox.enqueued",
  "session.text.ended",
  "session.step.ended",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.synthetic",
  "session.idle",
] as const;

/** How a lost event stream, or a read that failed, is tried again. */
const again = Schedule.min([
  Schedule.exponential("1 second"),
  Schedule.spaced("30 seconds"),
]);

/** Each boundary event on the session's stream is a reason to look; so is every reconnect. */
const triggers = (oc: OpenCode["Service"], session: string) =>
  oc
    .events(session, boundaryEvents)
    .pipe(Stream.retry(again), Stream.repeat(Schedule.spaced("1 second")));

/** A follow's look reads this many pages back for its mark, and no further. */
const followPages = 5;

/** A message with whether a reply follows it. */
interface Placed {
  readonly message: Wire.MessageInfo;
  readonly later: boolean;
}

/**
 * The messages after `mark`, newest first, and `mark` itself when it may have
 * changed since. `found` is false when the pages read don't reach it.
 */
const newer = Effect.fnUntraced(function* (
  oc: OpenCode["Service"],
  session: string,
  mark: string | undefined,
): Effect.fn.Return<
  { readonly fresh: ReadonlyArray<Placed>; readonly found: boolean },
  SessionError
> {
  const fresh: Array<Placed> = [];
  let later = false;
  let reached = false;
  let cursor: string | undefined;

  for (let pages = 0; pages < followPages; pages++) {
    const page = yield* oc.messages(session, {
      order: "desc",
      // Usually the mark is only a few messages back
      limit: pages === 0 ? 8 : pageSize,
      cursor,
    });

    for (const message of page.messages) {
      reached ||= message.id === mark;

      if (reached && isFinal(message, later)) return { fresh, found: true };

      fresh.push({ message, later });
      later ||= isReply(message);
    }

    cursor = page.next;

    if (cursor === undefined || page.messages.length === 0)
      return { fresh, found: reached || mark === undefined };
  }

  return { fresh, found: false };
});

/**
 * The newest message with nothing unfinished at or before it, which is where
 * a follow given no `after` starts. Only a reply is ever open, so it looks
 * back past the newest one, however many other messages have landed since, as
 * far as a look reads.
 */
const lastFinished = Effect.fnUntraced(function* (
  oc: OpenCode["Service"],
  session: string,
): Effect.fn.Return<string | undefined, SessionError> {
  let later = false;
  let mark: string | undefined;
  let cursor: string | undefined;

  for (let pages = 0; pages < followPages; pages++) {
    const page = yield* oc.messages(session, {
      order: "desc",
      limit: pages === 0 ? 8 : pageSize,
      cursor,
    });

    for (const message of page.messages) {
      if (!isFinal(message, later)) mark = undefined;
      else {
        mark ??= message.id;

        if (later) return mark;
      }

      later ||= isReply(message);
    }

    cursor = page.next;

    if (cursor === undefined || page.messages.length === 0) break;
  }

  return mark;
});

/** What one follower has been sent. */
interface Follower {
  /** Whether it takes messages cut down, as `brief` does. */
  readonly brief: boolean;
  /** The newest message with nothing unfinished at or before it: looks read what came after. */
  mark: string | undefined;
  /** What was last sent under each id that may still change. */
  readonly sent: Map<string, TranscriptMessage>;
  /**
   * The newest replies sent finished, which no rewrite follows: kept past the
   * mark, as text events can still be on their way.
   */
  readonly settled: Set<string>;
  /** The notices last seen waiting. */
  noticed: ReadonlySet<string>;
  /** Replies being put together from their text events, until each is finished. */
  assembly: Delta.Assembly;
  readonly born: Map<string, DateTime.DateTime>;
  /** Replies joined midway, still to be read. */
  readonly joined: Set<string>;
}

/** How many finished replies are remembered: far more than land while one's events wait. */
const settledKept = 32;

/** Lets go of what was put together for a reply, now it's finished. */
const over = (follower: Follower, id: string) => {
  follower.assembly = Delta.forget(follower.assembly, id);
  follower.born.delete(id);
  follower.joined.delete(id);
};

/** The message to send the follower, unless it already has it as it is. */
const send = (
  follower: Follower,
  whole: TranscriptMessage,
): ReadonlyArray<TranscriptMessage> => {
  const message = follower.brief ? brief(whole) : whole;
  const last = follower.sent.get(message.id);

  // A rewrite can be further on than a read that was under way
  const next =
    message.unfinished === true &&
    last?.unfinished === true &&
    last.text.startsWith(message.text)
      ? Object.assign({}, message, { text: last.text })
      : message;

  if (last !== undefined && Equal.equals(last, next)) return [];

  follower.sent.set(next.id, next);

  // Only a reply is ever rewritten
  if (next.role !== "assistant") return [next];

  if (next.unfinished === true) follower.settled.delete(next.id);
  else {
    follower.settled.add(next.id);
    over(follower, next.id);

    for (const oldest of follower.settled) {
      if (follower.settled.size <= settledKept) break;

      follower.settled.delete(oldest);
    }
  }

  return [next];
};

/**
 * What a look owes the follower, oldest first: each message that differs from
 * what it was last sent. The mark moves up over the finished ones, and what
 * was kept for them, and for notices gone from the inbox, is let go.
 */
const owed = (
  follower: Follower,
  fresh: ReadonlyArray<Placed>,
  notices: ReadonlyArray<TranscriptMessage>,
): ReadonlyArray<TranscriptMessage> => {
  const out: Array<TranscriptMessage> = [];
  let passing = true;

  for (const { message, later } of fresh.toReversed()) {
    const shown = shownAs(message, later);

    if (Option.isSome(shown)) out.push(...send(follower, shown.value));

    passing &&= isFinal(message, later);

    if (passing) {
      follower.mark = message.id;
      follower.sent.delete(message.id);
      over(follower, message.id);
    }
  }

  const waiting = new Set<string>(notices.map((notice) => notice.id));
  const landed = new Set(fresh.map(({ message }) => message.id));

  // One that became a message is kept until the mark passes it
  for (const id of follower.noticed)
    if (!waiting.has(id) && !landed.has(id)) follower.sent.delete(id);

  follower.noticed = waiting;

  return [...out, ...notices.flatMap((notice) => send(follower, notice))];
};

const isPassing = (error: SessionError | AfterNotFound) =>
  Predicate.isTagged(error, "OpenCodeUnavailable") ||
  Predicate.isTagged(error, "OpenCodeRejected");

/** The read, tried until OpenCode answers it, with one line when it starts failing and one when it's over. */
const steadily = <A>(
  session: string,
  reading: Effect.Effect<A, SessionError | AfterNotFound>,
) =>
  Effect.suspend(() => {
    let failing = false;

    return reading.pipe(
      Effect.tapError((error) => {
        if (failing || !isPassing(error)) return Effect.void;

        failing = true;

        return Effect.logWarning(
          `Reading ${session} to follow it failed, trying again: ${error._tag}`,
        );
      }),
      Effect.retry({ while: isPassing, schedule: again }),
      Effect.tap(() =>
        failing
          ? Effect.logInfo(`Reading ${session} to follow it works again`)
          : Effect.void,
      ),
    );
  });

/** New and changed messages as they land. */
const landed = (
  oc: OpenCode["Service"],
  session: string,
  follower: Follower,
  after: string | undefined,
): Stream.Stream<TranscriptMessage, SessionError | AfterNotFound> => {
  const look = Effect.gen(function* () {
    const { fresh, found } = yield* newer(oc, session, follower.mark);

    if (!found && after !== undefined)
      return yield* new AfterNotFound({
        session: decodeSession(session),
        after,
      });

    return {
      // A mark that's gone leaves only the newest page to send
      fresh: found ? fresh : fresh.slice(0, pageSize),
      notices: yield* waitingNotices(oc, session),
    };
  });

  return triggers(oc, session).pipe(
    Stream.mapEffect(() =>
      steadily(session, look).pipe(
        Effect.map(({ fresh, notices }) => owed(follower, fresh, notices)),
      ),
    ),
    Stream.flattenIterable,
  );
};

/** A message's text parts, in the order their events number them. */
const textsOf = (message: Wire.MessageInfo): ReadonlyArray<string> =>
  message.type !== "assistant"
    ? []
    : (message.content ?? []).flatMap((part) =>
        Predicate.hasProperty(part, "type") && part.type === "text"
          ? [textOfParts([part])]
          : [],
      );

/** How often a reply being written is sent again, at most. */
export const rewriteEvery = "200 millis";

/**
 * A reply as it is written: each batch of text events (a window of
 * `rewriteEvery`) leaves one rewrite per message it touched, under the
 * message's own id, holding the text so far and never less than was sent.
 * A message joined midway is read once, as OpenCode's own copy has the words
 * from before. A message sent finished is left alone and forgotten.
 */
const writing = (
  oc: OpenCode["Service"],
  session: string,
  follower: Follower,
): Stream.Stream<TranscriptMessage, SessionError> =>
  Stream.unwrap(
    Effect.sync(() => {
      const { born, joined } = follower;

      const readWhole = (id: string) =>
        oc.message(session, id).pipe(
          // The next words, or the look at its end, bring it anyway
          Effect.option,
        );

      return oc.events(session, Delta.textEvents).pipe(
        Stream.retry(again),
        Stream.repeat(Schedule.spaced("1 second")),
        Stream.groupedWithin(64, rewriteEvery),
        Stream.mapEffect((batch) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const touched = new Set<string>();

            // The look lets go of a finished reply between any two of these
            // reads, so the assembly is taken from the follower each time
            for (const event of batch) {
              // A stream opened again may have lost words
              if (event.type === "connected") {
                follower.assembly = Delta.lapse(follower.assembly);

                for (const id of follower.assembly.keys()) joined.add(id);
              }

              const next = Delta.apply(follower.assembly, event);
              const id = next.message ?? next.missed;

              follower.assembly = next.state;

              if (id === undefined) continue;

              touched.add(id);

              if (next.missed !== undefined) joined.add(id);

              if (!born.has(id)) born.set(id, now);
            }

            const open = [...touched].filter((id) => !follower.settled.has(id));

            for (const id of open)
              if (!Delta.whole(follower.assembly, id)) joined.add(id);

            const read = new Map<string, Option.Option<TranscriptMessage>>();

            for (const id of open) {
              if (!joined.has(id)) continue;

              const message = yield* readWhole(id);

              if (Option.isSome(message) && !follower.settled.has(id)) {
                follower.assembly = Delta.seed(
                  follower.assembly,
                  id,
                  textsOf(message.value),
                );

                // Read once: from here the deltas carry it
                if (Delta.whole(follower.assembly, id)) joined.delete(id);
              }

              read.set(
                id,
                Option.flatMap(message, (found) => shownAs(found, false)),
              );
            }

            // Events can arrive after the look has sent their reply finished
            for (const id of touched)
              if (follower.settled.has(id)) over(follower, id);

            return open.flatMap((id) => {
              if (follower.settled.has(id)) return [];

              const state = follower.assembly;
              const fromRead = read.get(id);

              if (fromRead !== undefined)
                return Option.match(fromRead, {
                  onNone: () => [],
                  // Finished ones are the look's to send
                  onSome: (message) =>
                    message.unfinished === true
                      ? send(
                          follower,
                          // The deltas heard can be past what was read
                          Delta.whole(state, id)
                            ? Object.assign({}, message, {
                                text: Delta.textOf(state, id),
                              })
                            : message,
                        )
                      : [],
                });

              const text = Delta.textOf(state, id);
              const last = follower.sent.get(id);

              if (text === "" || last?.text.startsWith(text) === true)
                return [];

              return Option.match(
                last === undefined
                  ? decodeMessage({
                      id,
                      role: "assistant",
                      text,
                      unfinished: true,
                      at: DateTime.formatIso(born.get(id) ?? now),
                    })
                  : Option.some(Object.assign({}, last, { text })),
                {
                  onNone: () => [],
                  onSome: (message) => send(follower, message),
                },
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
 * A session's messages as they land and change. `after` is the newest message
 * the caller holds with nothing unfinished before it, and one not found ends
 * the follow with `AfterNotFound`; without it the follow starts at the last
 * finished message of the moment of the call. With `live`, a reply is also
 * sent as it is written: rewrites of its message under its id, until the
 * complete message replaces them. Without it no delta is asked for.
 */
export const follow = (
  oc: OpenCode["Service"],
  session: string,
  options: {
    readonly live?: boolean | undefined;
    readonly after?: string | undefined;
    readonly brief?: boolean | undefined;
  } = {},
): Stream.Stream<TranscriptMessage, SessionError | AfterNotFound> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { live, after } = options;

      const follower: Follower = {
        brief: options.brief === true,
        mark: after ?? (yield* lastFinished(oc, session)),
        sent: new Map(),
        settled: new Set(),
        noticed: new Set(),
        assembly: Delta.empty,
        born: new Map(),
        joined: new Set(),
      };

      const complete = landed(oc, session, follower, after);

      return live === true
        ? Stream.merge(complete, writing(oc, session, follower))
        : complete;
    }),
  );
