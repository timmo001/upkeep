/**
 * The door's watcher: every 30 seconds (Effect `Clock`) it reads, from this
 * machine's Plannotator Inbox, the threads Upkeep sent into through this door
 * and the threads Upkeep's sessions on this machine posted in with the
 * Inbox's own tool, and passes each message from him to `inbox.ingest` as an
 * `IncomingReply` with its question answers. The Inbox keeps an answer on
 * the message that asked, so a reply's answers are those of the message it
 * replies to. The server de-duplicates by
 * message id, so a reply passed twice is routed once; the marks of what was
 * last seen are in memory only, so on start each thread is read once from its
 * last 24 hours, then from its newest message on. A mark moves only after
 * every reply before it was ingested, so a thread that can't be read, or an
 * ingest that fails, is looked at again on the next pass.
 *
 * The Inbox lists, per session and folder, the threads a session posted in
 * and which hold something he wrote that no agent has read yet. For each
 * live session of this machine, and each that ended in the last 24 hours (its
 * owner takes its replies), it lists its own folder, the live ones every pass
 * and the ended ones every two minutes, as each listing is a process and
 * there are many more ended sessions than live ones; a live coordinator is
 * listed in every folder the Inbox has a project for too, every two minutes,
 * as it may post about any repository. The Inbox lists only one session's
 * threads, in one folder, per call, so there is no one call for several.
 * A reply found that way carries the
 * session, so the server links the thread to it. A thread the server already
 * knows from Upkeep's own sends is read as before, not twice.
 *
 * A reply the Inbox lists as unread by every agent is never skipped, whatever
 * an agent wrote after it, on the first read of a thread, after a restart
 * too: the server's own record of what it routed is what keeps it from being
 * delivered twice. One an agent has read counts as delivered to that agent,
 * and is passed on to a session whose thread it is only when nobody handled
 * it: neither an agent that replied to it, nor an earlier coordinator session
 * of the same coordinator reading it. A session the Inbox wakes itself (a
 * live agent of its own, or one Plannotator's Resume also runs) gets three
 * minutes for that wake first, so a reply wakes it once.
 */
import { IncomingReply } from "@upkeep/api/inbox/Schema";
import { SessionId } from "@upkeep/api/ids";
import { Service as InboxService } from "@upkeep/api/inbox/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import type { Session } from "@upkeep/api/sessions/Schema";
import {
  Clock,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Schema,
} from "effect";
import { WorkerConfig } from "../runtime/Config.ts";
import { Identity } from "../runtime/Hello.ts";
import { DoorConfig } from "./Door.ts";
import { runningElsewhere } from "./Elsewhere.ts";
import { make as makePlannotator } from "./Plannotator.ts";

export const every = Duration.seconds(30);

/** How far back the first look at a thread goes. */
export const lookBack = Duration.hours(24);

/** How often a live coordinator is listed in every folder, not only its own. */
export const wideEvery = Duration.minutes(2);

/**
 * How often the sessions that ended are listed. Each listing is a process of
 * its own, so the many ended ones are looked at less often than the live
 * ones; a reply to one waits that long at most.
 */
export const endedEvery = Duration.minutes(2);

/**
 * How long a reply for a session the Inbox itself wakes is left to that wake
 * before the door passes it on as well, so one reply wakes once.
 */
export const wakeGrace = Duration.minutes(3);

/** Folders that only hold an agent run's own scratch threads, never a session's. */
const scratch =
  /\/upkeep-agent-(?:heal|survey|wiki)-|\/\.cache\/upkeep\/scratch\//;

/** The threads one session posted in, in one folder, as the Inbox lists them. */
const Listed = Schema.Struct({
  threads: Schema.Array(
    Schema.Struct({
      thread_id: Schema.String,
      unread: Schema.optionalKey(Schema.Boolean),
      tagged_you: Schema.optionalKey(Schema.Boolean),
      last_person_message_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
      last_person_at: Schema.optionalKey(
        Schema.NullOr(Schema.Union([Schema.String, Schema.Finite])),
      ),
    }),
  ),
});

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
  author: Schema.Struct({
    kind: Schema.String,
    /** The session an agent wrote as, in a full read. */
    session: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  created_at: Schema.optionalKey(
    Schema.NullOr(Schema.Union([Schema.String, Schema.Finite])),
  ),
  reply_to: Schema.optionalKey(Schema.NullOr(Schema.String)),
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  questions: Schema.optionalKey(Schema.Array(Question)),
  /** In a full read, the first agent that read this message of his: its session, or none for a read with no session (the door's own). */
  read_by_agent: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        session: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

type Message = typeof Message.Type;

/** A session id as Plannotator names it: `<host>:<id>` or the bare id. */
const bare = (session: string) => session.slice(session.lastIndexOf(":") + 1);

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

/**
 * Where the run of his messages that ends in the one the Inbox lists as
 * unread begins; his messages before it, with an agent's between, may have
 * been read and answered. Nothing is cut when the unread one isn't in the
 * window, or isn't known.
 */
const unreadRunStart = (
  messages: ReadonlyArray<Message>,
  person: string | undefined,
) => {
  let start = messages.findIndex((message) => message.id === person);

  if (start < 0) return -1;

  while (start > 0 && messages[start - 1]?.author.kind === "person") start -= 1;

  return start;
};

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
  const { call, projects, watched } = yield* makePlannotator(project);
  const inbox = yield* InboxService;
  const sessions = yield* Sessions.Service;
  const files = yield* FileSystem.FileSystem;
  const marks = new Map<string, string>();
  /** The answers already passed on, so a later reply doesn't carry them again. */
  const passed = new Set<string>();
  /** For a thread found under a session, the message of his last read and ingested. */
  const seen = new Map<string, string>();

  /** What a thread found under a session carries: the session, his message the Inbox lists last, and whether that one is looked at only because another agent has already read it. */
  interface Found {
    readonly session: Session["id"];
    readonly person: string | undefined;
    readonly elsewhere?: boolean;
  }

  /** Threads found under a session whose read or ingest failed, looked at again whatever the Inbox lists. */
  const pending = new Map<string, Found>();

  let lastWide = Number.NEGATIVE_INFINITY;
  let lastEnded = Number.NEGATIVE_INFINITY;

  /**
   * Reads one thread and ingests his messages in it. `session` is the Upkeep
   * session found to have posted there: the replies carry it. `person` is the
   * message the Inbox lists as unread by every agent, which is never skipped,
   * whatever an agent wrote after it and however old it is, unless `session`
   * itself wrote in the thread after it: that is its answer, and sent with the
   * Inbox's own tool without reading. On a first read his messages before the
   * run that ends in it are taken as answered. `elsewhere` is a thread the
   * Inbox lists as read, which it does when any agent has: only `person`,
   * and only when the agent that read it isn't `session` and nobody handled
   * it (see `passedOn`), is ingested.
   */
  const watch = Effect.fnUntraced(function* (
    thread: string,
    now: number,
    session?: Session["id"],
    person?: string,
    elsewhere = false,
  ) {
    const mark = marks.get(thread);

    const read = yield* call(
      "read_thread",
      {
        thread_id: thread,
        limit: 100,
        include_resolved: true,
        ...(session !== undefined && { format: "full" }),
        ...(mark !== undefined && { after: mark }),
      },
      Read,
    ).pipe(Effect.option);

    if (Option.isNone(read)) return false;

    const messages = read.value.thread.messages;

    const people = messages.filter(
      (message) => message.author.kind === "person",
    );

    const answered =
      session === undefined || mark !== undefined
        ? -1
        : unreadRunStart(messages, person);

    // The last message of his the session itself answered, with the Inbox's
    // own tool and so without reading the thread: a message of its own that
    // replies to it (one that replies to the thread's first message, or to
    // none, may be anything and isn't an answer)
    const replied =
      session === undefined
        ? -1
        : Math.max(
            -1,
            ...messages.map((message) => {
              if (
                message.author.kind !== "agent" ||
                message.author.session == null ||
                bare(message.author.session) !== session ||
                message.reply_to == null
              )
                return -1;

              const target = messages.findIndex(
                (one) => one.id === message.reply_to,
              );

              return target >= 0 && messages[target]?.author.kind === "person"
                ? target
                : -1;
            }),
          );

    /**
     * Whether a reply of his that another agent read is passed on to
     * `session`: it is when that agent isn't `session`, unless it was already
     * handled. Handled is an agent of the thread having replied to it directly,
     * whoever it was, or the agent that read it being an earlier coordinator
     * session of the same coordinator as `session` (a handover, not a stranger
     * taking the read). One already routed is absorbed by the server.
     */
    const passedOn = Effect.fnUntraced(function* (message: Message) {
      const by = message.read_by_agent?.session;

      if (by == null || session === undefined || bare(by) === session)
        return false;

      if (
        messages.some(
          (one) => one.author.kind === "agent" && one.reply_to === message.id,
        )
      )
        return false;

      const reader = yield* Effect.option(
        sessions.get({ session: SessionId.make(bare(by)) }),
      );

      const owner = yield* Effect.option(sessions.get({ session }));

      return !(
        Option.isSome(reader) &&
        Option.isSome(owner) &&
        reader.value.role === "coordinator" &&
        reader.value.owner.coordinator === owner.value.owner.coordinator
      );
    });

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

      const index = messages.indexOf(message);

      const forwarded =
        elsewhere && message.id === person ? yield* passedOn(message) : false;

      if (
        // The session answered it itself, or another agent that isn't it
        // took it first (never ingested, when it's the session's own read,
        // or the agent that read it, or one that replied to it, was its
        // coordinator's own)
        index <= replied ||
        (elsewhere && !forwarded) ||
        (message.id !== person &&
          ((mark === undefined &&
            now - DateTime.toEpochMillis(at) > Duration.toMillis(lookBack)) ||
            index < answered))
      ) {
        for (const [id] of mine) passed.add(id);

        continue;
      }

      const reply = yield* decodeReply({
        door: identity.machine,
        thread,
        message: message.id,
        ...(message.reply_to != null && { inReplyTo: message.reply_to }),
        ...(session !== undefined && { session }),
        text: message.body ?? "",
        answers: Object.fromEntries(
          mine.map(
            ([, answer]) =>
              [`${answer.asked}/${answer.key}`, answer.text] as const,
          ),
        ),
        at: DateTime.formatIso(at),
      }).pipe(Effect.orDie);

      yield* inbox.ingest(reply);

      for (const [id] of mine) passed.add(id);
    }

    const newest = messages.at(-1);

    if (newest !== undefined) marks.set(thread, newest.id);

    return true;
  });

  const liveStates = new Set<Session["state"]>([
    "starting",
    "running",
    "waiting",
    "idle",
    "compacting",
  ]);

  /**
   * The sessions on this machine whose threads are looked for: the live ones,
   * coordinators first, then, on the passes that are due for them (`ended`),
   * those that ended in the last 24 hours, whose owner takes their replies.
   */
  const sessionsToWatch = Effect.fnUntraced(function* (
    now: number,
    ended: boolean,
  ) {
    const all = yield* sessions.list({ machine: identity.machine });

    const wanted = all.filter(
      (session) =>
        liveStates.has(session.state) ||
        (ended &&
          session.endedAt !== undefined &&
          now - DateTime.toEpochMillis(session.endedAt) <=
            Duration.toMillis(lookBack)),
    );

    const rank = (session: Session) =>
      (liveStates.has(session.state) ? 0 : 2) +
      (session.role === "coordinator" ? 0 : 1);

    return wanted.toSorted((a, b) => rank(a) - rank(b));
  });

  /**
   * The threads those sessions posted in that hold something he wrote that no
   * agent has read, each under the first session that lists it.
   */
  const sessionThreads = Effect.fnUntraced(function* (now: number) {
    const wide = now - lastWide >= Duration.toMillis(wideEvery);

    if (wide) lastWide = now;

    const ended = now - lastEnded >= Duration.toMillis(endedEvery);

    if (ended) lastEnded = now;

    const wideRoots = wide
      ? yield* projects.pipe(
          Effect.map((all) => all.filter((root) => !scratch.test(root))),
          Effect.orElseSucceed(() => []),
        )
      : [];

    const found = new Map<string, Found>();

    const listings = (yield* Effect.forEach(
      yield* sessionsToWatch(now, ended),
      (session) =>
        Effect.forEach(
          [
            ...new Set([
              session.directory,
              ...(wide &&
              session.role === "coordinator" &&
              liveStates.has(session.state)
                ? wideRoots
                : []),
            ]),
          ],
          (root) =>
            call(
              "read_thread",
              { project_path: root, include_resolved: true, limit: 30 },
              Listed,
              session.id,
            ).pipe(
              Effect.map(({ threads }) =>
                threads.map((thread) => ({ session: session.id, thread })),
              ),
              Effect.orElseSucceed(() => []),
            ),
          { concurrency: 4 },
        ),
      { concurrency: 2 },
    )).flat(2);

    // Threads with something of his the Inbox lists as unread by every
    // agent. The flag is one for all agents, so a reply a worker or reviewer
    // sharing the thread read first shows as read to the session that owns
    // it: a recent reply of his that's listed as read is looked at as well,
    // and passed on when the agent that read it wasn't this session.
    const unread = listings.flatMap(({ session, thread }) => {
      const person = thread.last_person_message_id ?? undefined;

      if (person === undefined || seen.get(thread.thread_id) === person)
        return [];

      const flagged = thread.unread === true || thread.tagged_you === true;

      const wrote = thread.last_person_at;

      const wroteAt =
        wrote === null || wrote === undefined
          ? Number.NaN
          : Predicate.isNumber(wrote)
            ? wrote
            : Date.parse(wrote);

      if (!flagged && !(now - wroteAt <= Duration.toMillis(lookBack)))
        return [];

      return [
        {
          session,
          id: thread.thread_id,
          person,
          elsewhere: !flagged,
          // The Inbox's own wake may still be on its way to it
          young: flagged && now - wroteAt < Duration.toMillis(wakeGrace),
        },
      ];
    });

    // A session the Inbox wakes itself, or one something else here also runs
    // (Plannotator's Resume), has its replies left to that wake first; the
    // door takes over only when it hasn't delivered in time
    const asked = new Set(
      unread.filter((one) => one.young).map((one) => one.session),
    );

    const woken =
      asked.size === 0
        ? new Set<string>()
        : yield* watched.pipe(
            Effect.orElseSucceed(() => new Set<string>()),
            Effect.flatMap((live) =>
              runningElsewhere(
                asked,
                new Set([...live].filter((id) => id.startsWith("lch_"))),
              ).pipe(
                Effect.provideService(FileSystem.FileSystem, files),
                Effect.map((here) => new Set([...live, ...here])),
              ),
            ),
          );

    for (const { session, id, person, young, elsewhere } of unread) {
      if (found.has(id) || (young && woken.has(session))) continue;

      found.set(id, { session, person, elsewhere });
    }

    return found;
  });

  const pass = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;

    // Threads the server has only because a reply created them belong to the
    // sessions' side, which looks at them while their session is watched
    const threads = (yield* inbox.threads({})).filter(
      (thread) =>
        thread.door === identity.machine && thread.subject !== thread.id,
    );

    const known = new Set<string>(threads.map((thread) => thread.id));

    // Each look is its own, and a failure is looked at again on the next pass,
    // so none can keep Upkeep's own threads from being read
    yield* Effect.gen(function* () {
      const found = yield* sessionThreads(now);

      const retry = [...pending].filter(([thread]) => !found.has(thread));

      yield* Effect.forEach(
        [
          ...retry.map(([thread, one]) => ({ thread, ...one })),
          ...[...found].map(([thread, one]) => ({ thread, ...one })),
        ].filter((one) => !known.has(one.thread)),
        ({ thread, session, person, elsewhere }) =>
          watch(thread, now, session, person, elsewhere).pipe(
            Effect.tap((read) =>
              Effect.sync(() => {
                if (!read) return;

                pending.delete(thread);

                if (person !== undefined) seen.set(thread, person);
              }),
            ),
            Effect.catchCause(() =>
              Effect.sync(() => {
                pending.set(thread, {
                  session,
                  person,
                  ...(elsewhere !== undefined && { elsewhere }),
                });
              }),
            ),
          ),
        { discard: true },
      );
    }).pipe(Effect.catchCause(() => Effect.void));

    yield* Effect.forEach(threads, (thread) => watch(thread.id, now), {
      discard: true,
    });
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
