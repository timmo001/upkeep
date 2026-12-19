/**
 * The door's watcher: every 30 seconds (Effect `Clock`) it reads, from this
 * machine's Plannotator Inbox, the threads the server says Upkeep sent into
 * through this door, and passes each message from him to `inbox.ingest` as an
 * `IncomingReply` with its question answers. The Inbox keeps an answer on
 * the message that asked, so a reply's answers are those of the message it
 * replies to. The server de-duplicates by
 * message id, so a reply passed twice is routed once; the marks of what was
 * last seen are in memory only, so on start each thread is read once from its
 * last 24 hours, then from its newest message on. A mark moves only after
 * every reply before it was ingested, so a thread that can't be read, or an
 * ingest that fails, is looked at again on the next pass.
 */
import { IncomingReply } from "@upkeep/api/inbox/Schema";
import { Service as InboxService } from "@upkeep/api/inbox/Service";
import {
  Clock,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Schema,
} from "effect";
import { WorkerConfig } from "../runtime/Config.ts";
import { Identity } from "../runtime/Hello.ts";
import { DoorConfig } from "./Door.ts";
import { make as makePlannotator } from "./Plannotator.ts";

export const every = Duration.seconds(30);

/** How far back the first look at a thread goes. */
export const lookBack = Duration.hours(24);

const Answer = Schema.Struct({
  selected: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
  other: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

type Answer = typeof Answer.Type;

/**
 * A question of the thread: its answer sits on the message that asked it, not
 * on his reply, and counts only once `state` says it was sent: an `open` or
 * `picked` one is a draft in his window, and `replaced` was set aside. Inline
 * on its message when the read includes it, else listed on the thread with
 * the id of the message that asked.
 */
const Question = Schema.Struct({
  message_id: Schema.optionalKey(Schema.String),
  key: Schema.String,
  state: Schema.optionalKey(Schema.String),
  answer: Schema.optionalKey(Schema.NullOr(Answer)),
});

const settled = new Set(["sent", "closed"]);

const Message = Schema.Struct({
  id: Schema.String,
  author: Schema.Struct({ kind: Schema.String }),
  created_at: Schema.optionalKey(
    Schema.NullOr(Schema.Union([Schema.String, Schema.Finite])),
  ),
  reply_to: Schema.optionalKey(Schema.NullOr(Schema.String)),
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  questions: Schema.optionalKey(Schema.Array(Question)),
});

type Message = typeof Message.Type;

const Read = Schema.Struct({
  thread: Schema.Struct({
    messages: Schema.Array(Message),
    questions: Schema.optionalKey(Schema.Array(Question)),
  }),
});

/** An answer as the text the server reads: the choices picked, else what he wrote instead. */
export const answerText = (answer: Answer): string => {
  const picked = (answer.selected ?? []).join(", ");

  if (picked !== "") return picked;

  return [answer.other, answer.note]
    .flatMap((text) => (text?.trim() ? [text.trim()] : []))
    .join("\n\n");
};

const decodeReply = Schema.decodeUnknownEffect(IncomingReply);

const timeOf = (message: Message) =>
  Effect.gen(function* () {
    const created = message.created_at;

    if (created === null || created === undefined) return yield* DateTime.now;

    return Predicate.isNumber(created)
      ? DateTime.makeUnsafe(created)
      : Option.getOrElse(DateTime.make(created), () => DateTime.makeUnsafe(0));
  });

export const make = Effect.gen(function* () {
  const identity = yield* Identity;
  const config = yield* WorkerConfig;
  const { project } = yield* config.section("door", DoorConfig);
  const { call } = yield* makePlannotator(project);
  const inbox = yield* InboxService;
  const marks = new Map<string, string>();
  /** The answers already passed on, so a later reply doesn't carry them again. */
  const passed = new Set<string>();

  const watch = Effect.fnUntraced(function* (thread: string, now: number) {
    const mark = marks.get(thread);

    const read = yield* call(
      "read_thread",
      {
        thread_id: thread,
        limit: 100,
        include_resolved: true,
        ...(mark !== undefined && { after: mark }),
      },
      Read,
    ).pipe(Effect.option);

    if (Option.isNone(read)) return;

    const messages = read.value.thread.messages;

    const people = messages.filter(
      (message) => message.author.kind === "person",
    );

    // Every answer already sent, from the questions inline on their messages
    // and from those the thread lists for messages outside the window.
    const answers = new Map<
      string,
      { readonly asked: string; readonly key: string; readonly text: string }
    >();

    for (const { asked, question } of [
      ...messages.flatMap((message) =>
        (message.questions ?? []).map((question) => ({
          asked: question.message_id ?? message.id,
          question,
        })),
      ),
      ...(read.value.thread.questions ?? []).flatMap((question) =>
        question.message_id === undefined
          ? []
          : [{ asked: question.message_id, question }],
      ),
    ])
      if (
        question.state !== undefined &&
        settled.has(question.state) &&
        question.answer != null
      )
        answers.set(`${thread}/${asked}/${question.key}`, {
          asked,
          key: question.key,
          text: answerText(question.answer),
        });

    // An answer rides on the reply to the message that asked it; failing
    // that, on the first reply of his after that message.
    const replyOf = (asked: string) => {
      const direct = people.find((person) => person.reply_to === asked);

      if (direct !== undefined) return direct.id;

      const position = messages.findIndex((message) => message.id === asked);

      return people.find((person) => messages.indexOf(person) > position)?.id;
    };

    for (const message of people) {
      const at = yield* timeOf(message);

      const mine = [...answers].filter(
        ([id, answer]) =>
          !passed.has(id) && replyOf(answer.asked) === message.id,
      );

      if (
        mark === undefined &&
        now - DateTime.toEpochMillis(at) > Duration.toMillis(lookBack)
      ) {
        for (const [id] of mine) passed.add(id);

        continue;
      }

      const reply = yield* decodeReply({
        door: identity.machine,
        thread,
        message: message.id,
        ...(message.reply_to != null && { inReplyTo: message.reply_to }),
        text: message.body ?? "",
        answers: Object.fromEntries(
          mine.map(([, answer]) => [answer.key, answer.text] as const),
        ),
        at: DateTime.formatIso(at),
      }).pipe(Effect.orDie);

      yield* inbox.ingest(reply);

      for (const [id] of mine) passed.add(id);
    }

    const newest = messages.at(-1);

    if (newest !== undefined) marks.set(thread, newest.id);
  });

  const pass = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const threads = yield* inbox.threads({});

    yield* Effect.forEach(
      threads.filter((thread) => thread.door === identity.machine),
      (thread) => watch(thread.id, now),
      { discard: true },
    );
  });

  return { pass };
});

/** The watcher running for as long as the layer lives. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const watcher = yield* make;

    yield* Effect.forkScoped(
      Effect.forever(
        watcher.pass.pipe(
          Effect.catchCause(() => Effect.void),
          Effect.andThen(Effect.sleep(every)),
        ),
      ),
    );
  }),
);
