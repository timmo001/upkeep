/**
 * The door's watcher: every 30 seconds (Effect `Clock`) it reads, from this
 * machine's Plannotator Inbox, the threads the server says Upkeep sent into
 * through this door, and passes each message from him to `inbox.ingest` as an
 * `IncomingReply` with its question answers. The server de-duplicates by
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

const Message = Schema.Struct({
  id: Schema.String,
  author: Schema.Struct({ kind: Schema.String }),
  created_at: Schema.optionalKey(
    Schema.NullOr(Schema.Union([Schema.String, Schema.Finite])),
  ),
  reply_to: Schema.optionalKey(Schema.NullOr(Schema.String)),
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  questions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        key: Schema.String,
        answer: Schema.optionalKey(Schema.NullOr(Answer)),
      }),
    ),
  ),
});

type Message = typeof Message.Type;

const Read = Schema.Struct({
  thread: Schema.Struct({ messages: Schema.Array(Message) }),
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

  const watch = Effect.fnUntraced(function* (thread: string, now: number) {
    const mark = marks.get(thread);

    const read = yield* call(
      "read_thread",
      {
        thread_id: thread,
        format: "full",
        include_resolved: true,
        ...(mark !== undefined && { after: mark }),
      },
      Read,
    ).pipe(Effect.option);

    if (Option.isNone(read)) return;

    const messages = read.value.thread.messages;

    for (const message of messages) {
      if (message.author.kind !== "person") continue;

      const at = yield* timeOf(message);

      if (
        mark === undefined &&
        now - DateTime.toEpochMillis(at) > Duration.toMillis(lookBack)
      )
        continue;

      const reply = yield* decodeReply({
        door: identity.machine,
        thread,
        message: message.id,
        ...(message.reply_to != null && { inReplyTo: message.reply_to }),
        text: message.body ?? "",
        answers: Object.fromEntries(
          (message.questions ?? []).flatMap((question) =>
            question.answer == null
              ? []
              : [[question.key, answerText(question.answer)] as const],
          ),
        ),
        at: DateTime.formatIso(at),
      }).pipe(Effect.orDie);

      yield* inbox.ingest(reply);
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
