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
 * last 24 hours, then from its newest message on. A full read is the whole
 * thread whatever it asks for, so what a mark has passed is left out here. A
 * mark moves only after every reply before it was ingested, so a thread that
 * can't be read, or an ingest that fails, is looked at again on the next pass.
 *
 * Each pass also sends the server what waits on the user (`waiting.ts`). A
 * list that can't be read sends nothing, so the server holds it as unknown
 * two minutes on, and an older server that knows no `inbox.report` fails that
 * call alone.
 *
 * Threads are read in full, so a verdict on a guided review (`review_verdict`,
 * `approved` or `changes_requested`) rides on his reply as an answer keyed
 * `<review message>/verdict`, and a choice picked on a card is passed with the
 * note he wrote beside it.
 *
 * The Inbox lists, per session and folder, the threads a session posted in
 * and which hold something he wrote that no agent has read yet. For each
 * live session of this machine, and each that ended in the last 24 hours (its
 * owner takes its replies), it lists its own folder, the live ones every pass
 * and the ended ones every two minutes; a live coordinator is listed in
 * every folder the Inbox has a project for too, every ten minutes, as it may
 * post about any repository. Each listing is a call of its own, so the ended ones and
 * the coordinators' folders are spread over the passes of their period
 * (`schedule.ts`), and a folder that doesn't exist here is left alone for
 * ten minutes after the Inbox says so. The Inbox lists only one session's
 * threads, in one folder, per call, so there is no one call for several.
 * A reply found that way carries the
 * session, so the server links the thread to it. A thread Upkeep started is
 * read as one the server knows, not twice.
 *
 * An answer no watched session lists, to one that ended longer ago or posted
 * in another folder, is found by listing each folder for anyone every ten
 * minutes, from ten minutes after the start, so every session's listing has
 * had its round. A thread found so with a message of his in the last 24 hours
 * is read under the session of Upkeep's on this machine that wrote what it
 * answers, by the same rules; one no such session wrote is left alone. An
 * archived thread counts too: the user often archives one seconds after
 * answering, and a go-ahead given so must not be lost.
 *
 * A Tidy the user pressed reaches a session on its next call to the Inbox,
 * once only, so a listing made as a session takes it, and the door passes it
 * on: to a live session unchanged, and for the ended ones of a coordinator as
 * one message to its current session, `endedEvery` after the first. It is kept
 * in memory until that wake succeeds, for `lookBack` at most. The copy of a
 * Tidy in a thread is never taken as a reply.
 *
 * The server also knows a thread somebody else started once one of Upkeep's
 * cards went into it. There only the replies about what the door posted
 * (under it, or answering it) are read as Upkeep's own; the rest are left to
 * the session, as before the card, and one an agent has already had is not
 * passed on again but as the paragraph below says. One no agent has had after
 * a round of the wide listing (`takeOver`) is passed on as Upkeep's own, as
 * nobody watched may list the thread.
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
import { IncomingReply, verdictKey } from "@upkeep/api/inbox/Schema";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { type CoordinatorId, SessionId } from "@upkeep/api/ids";
import { Service as InboxService } from "@upkeep/api/inbox/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import type { Session } from "@upkeep/api/sessions/Schema";
import {
  Cause,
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
import {
  make as makePlannotator,
  type PlannotatorFailed,
} from "./Plannotator.ts";
import { due } from "./schedule.ts";
import { mergeTidies } from "./tidy.ts";
import { finishedIn, waitingIn } from "./waiting.ts";

export const every = Duration.seconds(30);

/** How far back the first look at a thread goes. */
export const lookBack = Duration.hours(24);

/**
 * How often a live coordinator is listed in every folder, not only its own:
 * each (coordinator, folder) pair once, the pairs spread over the passes of
 * the period (`spreadOver`) so no pass carries the lot.
 */
export const wideEvery = Duration.minutes(10);

/**
 * How often the sessions that ended are listed, spread over the passes of the
 * period like the wide scan. Each listing is a call of its own, so the many
 * ended ones are looked at less often than the live ones; a reply to one
 * waits that long at most.
 */
export const endedEvery = Duration.minutes(2);

/** How long with no thread read before one is read only to see whether the Inbox's address still holds. */
export const addressEvery = Duration.minutes(10);

/**
 * How long nothing is said in a Daily summary's thread, one a day for good,
 * before it's looked at only every `wideEvery`.
 */
export const summaryQuiet = Duration.days(30);

/** How long the folders the Inbox has projects for are kept before it's asked again. */
export const projectsEvery = Duration.minutes(2);

/** The passes a round of listings is spread over: one fewer than fit in its period, so a round is done a pass before the next is due. */
const spreadOver = (period: Duration.Duration) =>
  Math.max(1, Duration.toMillis(period) / Duration.toMillis(every) - 1);

/**
 * How long a reply for a session the Inbox itself wakes is left to that wake
 * before the door passes it on as well, so one reply wakes once.
 */
export const wakeGrace = Duration.minutes(3);

/**
 * How long, in a thread somebody else started, a reply that isn't about the
 * door's posts is left to the session: a round of the wide listing and a pass,
 * after which one no agent has had is the door's.
 */
const takeOver = Duration.sum(wideEvery, every);

/** Folders of scratch threads, which are agent runs' own but for a coordinator's. */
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
  /** A Tidy waiting for the session listed as, handed out on this call and never again. */
  tidy: Schema.optionalKey(
    Schema.Struct({ id: Schema.String, text: Schema.String }),
  ),
});

/** A thread as a listing gives it. */
type ListedThread = (typeof Listed.Type)["threads"][number];

/** When the user last wrote in a listed thread; NaN when the Inbox doesn't say. */
const lastWroteAt = ({ last_person_at: wrote }: ListedThread) =>
  wrote === null || wrote === undefined
    ? Number.NaN
    : Predicate.isNumber(wrote)
      ? wrote
      : Date.parse(wrote);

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
  /** His reply that sent the answer. */
  sent_reply_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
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
  /** The session a reply of his is addressed to, when he picked one. */
  to: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        session: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  idempotency_key: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Set on a message of his he took back before an agent had it. */
  taken_back_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** On a reply of his the Inbox put into a session. */
  delivery: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ state: Schema.String })),
  ),
  questions: Schema.optionalKey(Schema.Array(Question)),
  /** Set on the copy of a Tidy in a thread, which is the Inbox's note and no reply. */
  tidy: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Schema.String }))),
  /** In a full read, his verdict on a guided review of ours: `of` is the review's message. */
  review_verdict: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        of: Schema.String,
        verdict: Schema.String,
      }),
    ),
  ),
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

/** A message the door posted: written as no session, under the key of a send (`ibx_…`) or of a withdrawal's line. */
const fromDoor = (message: Message) =>
  message.author.kind === "agent" &&
  message.author.session == null &&
  /^(ibx_|withdraw:)/.test(message.idempotency_key ?? "");

/** A session id as Plannotator names it: `<host>:<id>` or the bare id. */
const bare = (session: string) => session.slice(session.lastIndexOf(":") + 1);

const Read = Schema.Struct({
  thread: Schema.Struct({
    messages: Schema.Array(Message),
    questions: Schema.optionalKey(Schema.Array(Question)),
  }),
  /** The thread's full address, from this Inbox. */
  url: Schema.optionalKey(Schema.String),
});

/** The newest thread of a folder, and one thread read only for its address. */
const Newest = Schema.Struct({
  threads: Schema.Array(Schema.Struct({ thread_id: Schema.String })),
});

const Addressed = Schema.Struct({
  url: Schema.optionalKey(Schema.String),
});

/** An answer as the text the server reads: the choices picked, then the note written with them; else what he wrote instead. */
export const answerText = (answer: Answer): string => {
  const picked = (answer.selected ?? []).join(", ");

  return [picked, answer.other, answer.note]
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

/**
 * The session that wrote what the message `person` answers: the agent message
 * it replies to, else the last agent's before it. None when the door wrote it,
 * as it writes as no session.
 */
const writerOf = (messages: ReadonlyArray<Message>, person: string) => {
  const at = messages.findIndex((message) => message.id === person);

  const before = messages
    .slice(0, Math.max(0, at))
    .filter((message) => message.author.kind === "agent");

  const asked =
    before.find((message) => message.id === messages[at]?.reply_to) ??
    before.at(-1);

  // A script's message names no session, so its answer is the last one's that
  // wrote in the thread before it
  const writer =
    asked !== undefined && asked.author.session == null && !fromDoor(asked)
      ? before.findLast((message) => message.author.session != null)
      : asked;

  return writer?.author.session == null
    ? undefined
    : bare(writer.author.session);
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

  const { call, listing, everything, projects, watched } =
    yield* makePlannotator(project);

  const inbox = yield* InboxService;
  const sessions = yield* Sessions.Service;
  const coordinators = yield* Coordinators;
  const files = yield* FileSystem.FileSystem;
  const marks = new Map<string, string>();
  /** The marks of the door's own look at a thread somebody else started, apart from the session's. */
  const cardMarks = new Map<string, string>();
  /** The threads a session posted in that turned out to be Upkeep's own. */
  const ownThreads = new Set<string>();
  /** The answers already passed on, so a later reply doesn't carry them again. */
  const passed = new Set<string>();
  /** The replies already ingested, so a mark held back for a later look doesn't send them again. */
  const taken = new Set<string>();
  /** The replies left to the Inbox's wake, which a later look never takes as answered. */
  const waiting = new Set<string>();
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

  /** One listing of threads in a folder, a session's or, with none, anyone's; `mark` is where it is recorded as made, for those that come round on a period. */
  interface Listing {
    readonly session?: Session["id"];
    readonly root: string;
    readonly mark?: {
      readonly last: Map<string, number>;
      readonly key: string;
    };
  }

  /** When each ended session, each (coordinator, folder) pair and each folder for anyone was last listed. */
  const lastEnded = new Map<string, number>();
  const lastWide = new Map<string, number>();
  const lastAnyone = new Map<string, number>();

  /** The threads each watched session's listing last gave, by its session and folder. */
  const listed = new Map<string, ReadonlyArray<string>>();
  /** By thread, his message that no session of Upkeep's here wrote to, so it isn't read again for that. */
  const unowned = new Map<string, string>();
  /** The first pass, from which every session's listing gets its round before anyone's does. */
  let startedAt: number | undefined;

  const listingKey = (session: string, root: string) => `${session}\n${root}`;

  /** A Tidy a listing took, until its wake succeeds. */
  interface Tidy {
    readonly session: Session["id"];
    readonly text: string;
    readonly at: number;
  }

  /** The Tidies still to pass on, by the Inbox's note id. */
  const tidies = new Map<string, Tidy>();

  /** When each thread found quiet for `summaryQuiet` was last looked at. */
  const quiet = new Map<string, number>();

  /** Folders the Inbox said don't exist on this machine, and when: they are left alone for `wideEvery`. */
  const absent = new Map<string, number>();

  /** The folders the Inbox has projects for, as last asked, the scratch ones apart. */
  let known:
    | {
        readonly at: number;
        readonly roots: ReadonlyArray<string>;
        readonly scratches: ReadonlyArray<string>;
      }
    | undefined;

  /** The full address the latest read gave, and when one last gave or was asked for it. */
  let answeredAt: string | undefined;
  let addressedAt: number | undefined;

  const present = (root: string, now: number) =>
    now - (absent.get(root) ?? Number.NEGATIVE_INFINITY) >=
    Duration.toMillis(wideEvery);

  /** The folders a coordinator may have posted in, from the Inbox's projects when they were last read more than `projectsEvery` ago. */
  const wideRoots = Effect.fnUntraced(function* (now: number) {
    if (
      known === undefined ||
      now - known.at >= Duration.toMillis(projectsEvery)
    ) {
      const listed = yield* projects.pipe(
        Effect.map((all) => [...new Set(all)]),
        Effect.option,
      );

      if (Option.isSome(listed))
        known = {
          at: now,
          roots: listed.value.filter((root) => !scratch.test(root)),
          scratches: listed.value.filter((root) => scratch.test(root)),
        };
    }

    return known?.roots ?? [];
  });

  /** The Inbox refusing a folder that isn't on this machine. */
  const noFolder = (failed: PlannotatorFailed) =>
    failed.code === "validation_error" &&
    failed.message.includes("no such folder");

  /**
   * A card links to this Inbox even when the door has no thread of its own to
   * read, so while nothing else is read it reads one thread for its address
   * every `addressEvery`. A read with no session leaves his replies unread.
   */
  const lookForAddress = Effect.fnUntraced(function* (now: number) {
    if (
      addressedAt !== undefined &&
      now - addressedAt < Duration.toMillis(addressEvery)
    )
      return;

    const roots = yield* wideRoots(now);

    // The Inbox didn't answer, so the next pass asks
    if (known === undefined) return;

    addressedAt = now;

    for (const root of roots.filter((each) => present(each, now))) {
      const listed = yield* call(
        "read_thread",
        { project_path: root, include_resolved: true, limit: 1 },
        Newest,
      ).pipe(
        Effect.catchTag("PlannotatorFailed", (failed) =>
          Effect.sync(() => {
            if (noFolder(failed)) absent.set(root, now);

            return { threads: [] };
          }),
        ),
        Effect.option,
      );

      const thread = Option.getOrUndefined(listed)?.threads[0];

      if (thread === undefined) continue;

      const read = yield* call(
        "read_thread",
        { thread_id: thread.thread_id, limit: 1 },
        Addressed,
      ).pipe(Effect.option);

      const url = Option.getOrUndefined(read)?.url;

      // Only an answer changes the address: one that isn't published gives a
      // local one, which the server takes away
      if (url !== undefined) {
        answeredAt = url;

        return;
      }
    }
  });

  /** A thread read whole, or none when the Inbox didn't give it. */
  const readFull = (thread: string) =>
    call(
      "read_thread",
      {
        thread_id: thread,
        limit: 100,
        include_resolved: true,
        format: "full",
      },
      Read,
    ).pipe(Effect.option);

  /**
   * Reads one thread and ingests his messages in it. `known` is a thread the
   * server has from Upkeep's sends. `found` is what a thread found under a
   * session carries: `session` is the Upkeep session that posted there, and
   * the replies carry it. `person` is the message the Inbox lists as unread
   * by every agent, which is never skipped, whatever an agent wrote after it
   * and however old it is, unless `session` itself wrote in the thread after
   * it: that is its answer, and sent with the Inbox's own tool without
   * reading. On a first read his messages before the run that ends in it are
   * taken as answered. `elsewhere` is a thread the Inbox lists as read, which
   * it does when any agent has: only `person`, and only when the agent that
   * read it isn't `session` and nobody handled it (see `passedOn`), is
   * ingested.
   */
  const watch = Effect.fnUntraced(function* (
    thread: string,
    now: number,
    known: boolean,
    found?: Found,
  ) {
    const session = found?.session;
    const person = found?.person;
    const elsewhere = found?.elsewhere ?? false;

    const read = yield* readFull(thread);

    if (Option.isNone(read)) return false;

    if (read.value.url !== undefined) {
      answeredAt = read.value.url;
      addressedAt = now;
    }

    const messages = read.value.thread.messages.filter(
      (message) => message.tidy == null,
    );

    const lastAt = messages.at(-1)?.created_at;

    const spokenAt = Predicate.isNumber(lastAt)
      ? lastAt
      : Date.parse(lastAt ?? "");

    if (now - spokenAt > Duration.toMillis(summaryQuiet))
      quiet.set(thread, now);
    else quiet.delete(thread);

    // A thread the server knows that somebody else started: Upkeep only put
    // a card into it
    const first = messages.find((message) => message.id === thread);
    const joined = known && first !== undefined && !fromDoor(first);

    if (known && !joined && session !== undefined) {
      ownThreads.add(thread);

      return true;
    }

    const posted = new Set(
      messages.filter(fromDoor).map((message) => message.id),
    );

    const marked = joined && session === undefined ? cardMarks : marks;
    const mark = marked.get(thread);

    /** Where the last look got to; -1 reads as a first look. */
    const passedMark = messages.findIndex((message) => message.id === mark);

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

    /** Whether an agent, whoever it was, replied to this very message. */
    const repliedTo = (message: Message) =>
      messages.some(
        (one) => one.author.kind === "agent" && one.reply_to === message.id,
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

      if (session === undefined || message.delivery != null) return false;

      if (by != null && bare(by) === session) return false;

      // Addressed to another session, or taken back
      if (message.taken_back_at != null) return false;

      if (message.to?.session != null && bare(message.to.session) !== session)
        return false;

      if (repliedTo(message)) return false;

      // Read by no session is the door's own read (the Inbox records one even
      // for a peek), so no agent has had it
      if (by == null) return true;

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
      {
        readonly asked: string;
        readonly key: string;
        readonly text: string;
        readonly by: string | undefined;
      }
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
          by: question.sent_reply_id ?? undefined,
        });

    // An answer rides on the reply that sent it; failing that, on the reply
    // to the message that asked it, or the first reply of his after that one.
    const replyOf = (asked: string, by: string | undefined) => {
      if (people.some((person) => person.id === by)) return by;

      const direct = people.find((person) => person.reply_to === asked);

      if (direct !== undefined) return direct.id;

      const position = messages.findIndex((message) => message.id === asked);

      return people.find((person) => messages.indexOf(person) > position)?.id;
    };

    /** Where the session's own look got to. */
    const sessionMark = messages.findIndex(
      (message) => message.id === marks.get(thread),
    );

    /** A reply is still left to the session, so the door's mark stays. */
    let left = false;

    for (const message of people) {
      const at = yield* timeOf(message);

      const mine = [...answers].filter(
        ([id, answer]) =>
          !passed.has(id) && replyOf(answer.asked, answer.by) === message.id,
      );

      const index = messages.indexOf(message);

      const had =
        message.delivery?.state === "delivered" ||
        message.read_by_agent?.session != null;

      // In a thread somebody else started, a reply about what the door posted
      // is the door's and any other the session's: neither touches the
      // other's, nor its answers. One the session never takes, as when no
      // watched session lists the thread, is the door's after `takeOver`
      if (joined) {
        const about =
          posted.has(message.reply_to ?? "") ||
          posted.has(message.review_verdict?.of ?? "") ||
          mine.some(([, answer]) => posted.has(answer.asked));

        if (session !== undefined && about) continue;

        if (session === undefined && !about) {
          const answered = messages.some(
            (one) =>
              one.author.kind === "agent" &&
              one.author.session != null &&
              one.reply_to === message.id,
          );

          if (had || answered || index <= sessionMark) continue;

          if (now - DateTime.toEpochMillis(at) <= Duration.toMillis(takeOver)) {
            left = true;

            continue;
          }
        }
      }

      // One no session has read is passed on wherever it is in the thread: he
      // may have answered several since the last look
      const forwarded =
        elsewhere &&
        (message.id === person || message.read_by_agent?.session == null)
          ? yield* passedOn(message)
          : false;

      // Several agents can post in one thread, so who wrote the message this
      // is about goes with it, whoever the thread belongs to
      const subject =
        message.review_verdict?.of ?? mine[0]?.[1].asked ?? message.reply_to;

      const asker = bare(
        messages.find((one) => one.id === subject)?.author.session ?? "",
      );

      // The Inbox may still be waking the session that wrote it. One already
      // waiting is held for the whole time, though a later reply of his has
      // made the thread unread since
      if (
        !had &&
        (forwarded || waiting.has(message.id)) &&
        asker !== "" &&
        index > passedMark &&
        !taken.has(message.id) &&
        now - DateTime.toEpochMillis(at) < Duration.toMillis(wakeGrace)
      ) {
        left = true;
        waiting.add(message.id);

        continue;
      }

      // In a thread only scripts wrote in, what somebody has had stays theirs
      const theirs =
        !known &&
        session === undefined &&
        (had ||
          message.taken_back_at != null ||
          message.to?.session != null ||
          repliedTo(message));

      // A later reply the session answered doesn't settle one no agent has
      // had or replied to that is still waiting, or new since the last look
      const owed =
        !had &&
        !repliedTo(message) &&
        (waiting.has(message.id) || (passedMark >= 0 && index > passedMark));

      // There, one an agent already had is never passed on because the card
      // is new, and one no agent had is never taken as answered
      const settledBefore =
        joined && session !== undefined
          ? had &&
            (index < answered ||
              message.delivery?.state === "delivered" ||
              !(yield* passedOn(message)))
          : index < answered;

      // A reply under a card that the Inbox already handed to the thread's
      // agent isn't passed on to wake it again. An answer or a verdict on it
      // still is: the server takes those
      const woken =
        joined &&
        session === undefined &&
        message.delivery?.state === "delivered" &&
        mine.length === 0 &&
        message.review_verdict == null;

      if (
        // The session answered it itself, or another agent that isn't it
        // took it first (never ingested, when it's the session's own read,
        // or the agent that read it, or one that replied to it, was its
        // coordinator's own)
        woken ||
        theirs ||
        taken.has(message.id) ||
        (index <= replied && !owed) ||
        index <= passedMark ||
        (elsewhere && !forwarded) ||
        (message.id !== person &&
          !(waiting.has(message.id) && !had) &&
          ((passedMark < 0 &&
            now - DateTime.toEpochMillis(at) > Duration.toMillis(lookBack)) ||
            settledBefore))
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
        ...(asker !== "" && { asker }),
        text: message.body ?? "",
        answers: {
          ...Object.fromEntries(
            mine.map(
              ([, answer]) =>
                [`${answer.asked}/${answer.key}`, answer.text] as const,
            ),
          ),
          ...(message.review_verdict != null && {
            [`${message.review_verdict.of}/${verdictKey}`]:
              message.review_verdict.verdict,
          }),
        },
        at: DateTime.formatIso(at),
      }).pipe(Effect.orDie);

      yield* inbox.ingest(reply);

      taken.add(message.id);

      for (const [id] of mine) passed.add(id);
    }

    const newest = messages.at(-1);

    if (newest !== undefined && !left) marked.set(thread, newest.id);

    // One left under a session is looked at again on the next listing
    return session === undefined || !left;
  });

  const liveStates = new Set<Session["state"]>([
    "starting",
    "running",
    "waiting",
    "idle",
    "compacting",
  ]);

  /**
   * Of the sessions on this machine, those whose threads are looked for: the
   * live ones and those that ended in the last 24 hours (whose owner takes
   * their replies), coordinators first.
   */
  const sessionsToWatch = (all: ReadonlyArray<Session>, now: number) => {
    const wanted = all.filter(
      (session) =>
        liveStates.has(session.state) ||
        (session.endedAt !== undefined &&
          now - DateTime.toEpochMillis(session.endedAt) <=
            Duration.toMillis(lookBack)),
    );

    const rank = (session: Session) =>
      (liveStates.has(session.state) ? 0 : 2) +
      (session.role === "coordinator" ? 0 : 1);

    return wanted.toSorted((a, b) => rank(a) - rank(b));
  };

  /**
   * Of the threads listed for anyone, those no watched session's listing gave
   * with a message of his in the last `lookBack`, each under the session of
   * Upkeep's on this machine that wrote what it answers, however long ago that
   * session ended.
   */
  const lateAnswers = Effect.fnUntraced(function* (
    now: number,
    threads: ReadonlyArray<ListedThread>,
  ) {
    const theirs = new Set([...listed.values()].flat());

    const answered = new Map(
      threads.flatMap((thread) => {
        const id = thread.thread_id;
        const person = thread.last_person_message_id ?? undefined;

        return person === undefined ||
          theirs.has(id) ||
          ownThreads.has(id) ||
          seen.get(id) === person ||
          unowned.get(id) === person ||
          !(now - lastWroteAt(thread) <= Duration.toMillis(lookBack))
          ? []
          : [[id, { thread, person }] as const];
      }),
    );

    if (answered.size === 0) return [];

    const here = yield* sessions.list({ machine: identity.machine });

    return (yield* Effect.forEach(
      answered,
      ([id, { thread, person }]) =>
        Effect.gen(function* () {
          const read = yield* readFull(id);

          if (Option.isNone(read)) return [];

          const { messages } = read.value.thread;
          const writer = writerOf(messages, person);
          const session = here.find((one) => one.id === writer)?.id;

          if (session === undefined) {
            // Only scripts wrote in it, so no agent will ever have his
            // answer: it goes on with no session, which the server gives
            // to General. One with an agent of somebody else's is theirs,
            // as is one no agent has written in yet
            const agents = messages.filter(
              (message) => message.author.kind === "agent",
            );

            const nobodys =
              agents.length > 0 &&
              !agents.some(
                (message) =>
                  message.author.session != null || fromDoor(message),
              );

            const done =
              !nobodys ||
              (yield* watch(id, now, false).pipe(
                Effect.catchCause(() => Effect.succeed(false)),
              ));

            if (done) unowned.set(id, person);

            return [];
          }

          // One addressed to it is unread to it alone, which a listing for
          // anyone doesn't say. The door's own read has no session
          const message = messages.find((one) => one.id === person);

          const addressed =
            bare(message?.to?.session ?? "") === session &&
            message?.delivery == null &&
            message?.read_by_agent?.session == null;

          return [
            {
              session,
              thread: addressed ? { ...thread, unread: true } : thread,
            },
          ];
        }),
      { concurrency: 4 },
    )).flat();
  });

  /**
   * The threads those sessions posted in that hold something he wrote that no
   * agent has read, each under the first session that lists it, and the late
   * answers to sessions that list theirs no more.
   */
  const sessionThreads = Effect.fnUntraced(function* (now: number) {
    const all = yield* sessions.list({ machine: identity.machine });
    const watching = sessionsToWatch(all, now);

    const endedHere = watching.filter(
      (session) =>
        !liveStates.has(session.state) && present(session.directory, now),
    );

    const endedDue = new Set(
      due(
        endedHere.map((session) => session.id),
        lastEnded,
        now,
        Duration.toMillis(endedEvery),
        spreadOver(endedEvery),
      ),
    );

    const coordinators = watching.filter(
      (session) =>
        session.role === "coordinator" && liveStates.has(session.state),
    );

    const rounds = now - (startedAt ??= now) >= Duration.toMillis(wideEvery);

    const roots =
      coordinators.length === 0 && !rounds ? [] : yield* wideRoots(now);

    const pairs = coordinators.flatMap((coordinator) =>
      roots
        .filter((root) => root !== coordinator.directory && present(root, now))
        .map((root) => ({
          key: listingKey(coordinator.id, root),
          session: coordinator.id,
          root,
        })),
    );

    const wideDue = new Set(
      due(
        pairs.map((pair) => pair.key),
        lastWide,
        now,
        Duration.toMillis(wideEvery),
        spreadOver(wideEvery),
      ),
    );

    // Coordinators work in scratch folders of their own, which are listed for
    // anyone too: an answer to an earlier session there is found no other way
    const own = new Set(
      all.flatMap((session) =>
        session.role === "coordinator" ? [session.directory] : [],
      ),
    );

    const anyoneDue = rounds
      ? due(
          [
            ...roots,
            ...(known?.scratches ?? []).filter((root) => own.has(root)),
          ].filter((root) => present(root, now)),
          lastAnyone,
          now,
          Duration.toMillis(wideEvery),
          spreadOver(wideEvery),
        )
      : [];

    for (const key of lastEnded.keys())
      if (!endedHere.some((session) => session.id === key))
        lastEnded.delete(key);

    for (const key of lastWide.keys())
      if (!pairs.some((pair) => pair.key === key)) lastWide.delete(key);

    // Only what is still listed counts as a watched session's
    const listings = new Set([
      ...watching.map((session) => listingKey(session.id, session.directory)),
      ...pairs.map((pair) => pair.key),
    ]);

    for (const key of listed.keys()) if (!listings.has(key)) listed.delete(key);

    const tasks = [
      ...watching.flatMap((session): Array<Listing> => [
        ...(liveStates.has(session.state)
          ? present(session.directory, now)
            ? [{ session: session.id, root: session.directory }]
            : []
          : endedDue.has(session.id)
            ? [
                {
                  session: session.id,
                  root: session.directory,
                  mark: { last: lastEnded, key: session.id },
                },
              ]
            : []),
        ...pairs
          .filter(
            (pair) => pair.session === session.id && wideDue.has(pair.key),
          )
          .map((pair) => ({
            session: pair.session,
            root: pair.root,
            mark: { last: lastWide, key: pair.key },
          })),
      ]),
      ...anyoneDue.map((root): Listing => ({
        root,
        mark: { last: lastAnyone, key: root },
      })),
    ];

    const found = new Map<string, Found>();

    // A listing counts as made when the Inbox answered, or said the folder
    // isn't here: any other failure is made again on the next pass
    const rows = (yield* Effect.forEach(
      tasks,
      (task) =>
        call(
          "read_thread",
          {
            project_path: task.root,
            include_resolved: true,
            // For anyone, every thread of the folder shares the one list
            ...(task.session === undefined
              ? { asked_by: "anyone", limit: 100 }
              : { limit: 30 }),
          },
          Listed,
          task.session,
        ).pipe(
          Effect.map(({ threads, tidy }) => {
            const { session } = task;

            task.mark?.last.set(task.mark.key, now);

            if (session !== undefined) {
              listed.set(
                listingKey(session, task.root),
                threads.map((thread) => thread.thread_id),
              );

              if (tidy !== undefined)
                tidies.set(tidy.id, { session, text: tidy.text, at: now });
            }

            return threads.map((thread) => ({ session, thread }));
          }),
          Effect.catchTag("PlannotatorFailed", (failed) =>
            Effect.sync(() => {
              if (noFolder(failed)) {
                absent.set(task.root, now);
                task.mark?.last.set(task.mark.key, now);
              }

              return [];
            }),
          ),
        ),
      { concurrency: 4 },
    )).flat();

    const late = yield* lateAnswers(
      now,
      rows.flatMap(({ session, thread }) =>
        session === undefined ? [thread] : [],
      ),
    );

    // Threads with something of his the Inbox lists as unread by every
    // agent. The flag is one for all agents, so a reply a worker or reviewer
    // sharing the thread read first shows as read to the session that owns
    // it: a recent reply of his that's listed as read is looked at as well,
    // and passed on when the agent that read it wasn't this session.
    const unread = [
      ...rows.flatMap(({ session, thread }) =>
        session === undefined ? [] : [{ session, thread }],
      ),
      ...late,
    ].flatMap(({ session, thread }) => {
      const person = thread.last_person_message_id ?? undefined;

      if (person === undefined || seen.get(thread.thread_id) === person)
        return [];

      const flagged = thread.unread === true || thread.tagged_you === true;

      const wroteAt = lastWroteAt(thread);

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
      unread.flatMap((one) => (one.young ? [one.session] : [])),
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

    // Threads the listing of the highest rank calls read, though a lower one
    // may call them unread
    const readFirst = new Map(
      unread.toReversed().map((one) => [one.id, one.elsewhere]),
    );

    // Unread wins over read, and rank decides within each. The session that
    // says unread after a higher one said read is looked at as if the thread
    // were read elsewhere: what another agent had or answered stays theirs,
    // and the Inbox's wake still gets its three minutes
    for (const { session, id, person, young, elsewhere } of unread.toSorted(
      (a, b) => Number(a.elsewhere) - Number(b.elsewhere),
    )) {
      const shared = !elsewhere && readFirst.get(id) === true;

      if (found.has(id) || (!shared && young && woken.has(session))) continue;

      found.set(id, { session, person, elsewhere: elsewhere || shared });
    }

    return found;
  });

  /** Wakes `session` with the Tidies `ids`, forgotten only once that worked. */
  const wakeWithTidies = Effect.fnUntraced(function* (
    session: Session["id"],
    message: string,
    ids: ReadonlyArray<string>,
  ) {
    yield* sessions.wake({ session, reason: "reply", message });

    for (const id of ids) tidies.delete(id);
  });

  /** Tells the current session of `coordinator` what its ended sessions were asked. */
  const tellCurrent = (
    coordinator: CoordinatorId,
    held: ReadonlyArray<readonly [string, Tidy]>,
  ) =>
    Effect.gen(function* () {
      // Looked up only now, as it may have been replaced since the listing
      const { session } = yield* coordinators.get({ coordinator });

      // Tried again on the next pass
      if (session === undefined) return;

      yield* wakeWithTidies(
        session,
        mergeTidies(
          held.map(([, tidy]) => tidy.text),
          new Set(held.map(([, tidy]) => tidy.session)).size,
        ),
        held.map(([id]) => id),
      );
    }).pipe(
      Effect.catchTag("CoordinatorNotFound", () =>
        Effect.gen(function* () {
          for (const [id] of held) tidies.delete(id);

          yield* Effect.logWarning(
            `Dropped a Tidy: there is no coordinator ${coordinator} to pass it to`,
          );
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning(`Couldn't pass a Tidy on to ${coordinator}`, cause),
      ),
    );

  /**
   * Passes on the Tidies the listings took: a live session's to it, unchanged,
   * and ended sessions' as one message to their coordinator, `endedEvery`
   * after the first, by when every ended session has been listed.
   */
  const passOnTidies = Effect.fnUntraced(function* (now: number) {
    const ended = new Map<CoordinatorId, Array<readonly [string, Tidy]>>();

    for (const [id, tidy] of tidies) {
      if (now - tidy.at > Duration.toMillis(lookBack)) {
        tidies.delete(id);
        yield* Effect.logWarning(
          `Dropped a Tidy for ${tidy.session}: it couldn't be passed on in a day`,
        );

        continue;
      }

      const found = yield* Effect.option(
        sessions.get({ session: tidy.session }),
      );

      if (Option.isNone(found)) continue;

      if (liveStates.has(found.value.state)) {
        yield* wakeWithTidies(tidy.session, tidy.text, [id]).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `Couldn't pass a Tidy on to ${tidy.session}`,
              cause,
            ),
          ),
        );

        continue;
      }

      const { coordinator } = found.value.owner;
      const held = ended.get(coordinator);

      if (held === undefined) ended.set(coordinator, [[id, tidy]]);
      else held.push([id, tidy]);
    }

    for (const [coordinator, held] of ended)
      if (
        now - Math.min(...held.map(([, tidy]) => tidy.at)) >=
        Duration.toMillis(endedEvery)
      )
        yield* tellCurrent(coordinator, held);
  });

  /** What the list's reader has been told it can't read, so each is one line. */
  const told = new Set<string>();

  const tellOnce = (what: string, line: string) =>
    Effect.suspend(() => {
      if (told.has(what)) return Effect.void;

      told.add(what);

      return Effect.logWarning(line);
    });

  /** Whether the last list wasn't read or taken, so a failure that lasts is told once. */
  let unreported = false;

  /** When the finished threads were last reported. */
  let finishedAt: number | undefined;

  const reportWaiting = Effect.gen(function* () {
    const { threads, unread, unknown } = waitingIn(
      yield* listing,
      identity.machine,
    );

    for (const thread of unread)
      yield* tellOnce(
        `thread ${thread}`,
        `The Inbox's list has a thread the door can't read (${thread}), so fewer may show as waiting on you than are`,
      );

    for (const section of unknown)
      yield* tellOnce(
        `section ${section}`,
        `The Inbox's list has open questions in a section the door doesn't know, "${section}", and they aren't counted`,
      );

    const now = yield* Clock.currentTimeMillis;

    // Read apart and now and then: it's far larger, and what waits matters more
    const resolved =
      finishedAt === undefined ||
      now - finishedAt >= Duration.toMillis(wideEvery)
        ? yield* everything.pipe(
            Effect.map((list) => Option.some(finishedIn(list))),
            Effect.catch(() => Effect.succeedNone),
          )
        : Option.none();

    yield* inbox.report({
      door: identity.machine,
      threads,
      ...(Option.isSome(resolved) && { resolved: resolved.value }),
    });

    if (Option.isSome(resolved)) finishedAt = now;
  }).pipe(
    Effect.matchCauseEffect({
      onFailure: (cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;

        if (unreported) return Effect.void;

        unreported = true;

        const why = Cause.squash(cause);

        return Effect.logWarning(
          `What waits on you in the Inbox isn't reaching Upkeep: ${why instanceof Error ? why.message : String(why)}`,
        );
      },
      onSuccess: () => {
        if (!unreported) return Effect.void;

        unreported = false;

        return Effect.logInfo(
          "What waits on you in the Inbox reaches Upkeep again",
        );
      },
    }),
  );

  const pass = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;

    // Threads the server has only because a reply created them belong to the
    // sessions' side, which looks at them while their session is watched
    const threads = (yield* inbox.threads(
      // The server writes it only when it changed
      answeredAt === undefined
        ? {}
        : { answeredAt: { door: identity.machine, url: answeredAt } },
    )).filter(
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
        ].filter((one) => !ownThreads.has(one.thread)),
        ({ thread, session, person, elsewhere }) =>
          watch(thread, now, known.has(thread), {
            session,
            person,
            ...(elsewhere !== undefined && { elsewhere }),
          }).pipe(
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

    yield* passOnTidies(now);

    yield* Effect.forEach(
      threads.filter((thread) => {
        const lookedAt = quiet.get(thread.id);

        return !(
          lookedAt !== undefined &&
          thread.subject.startsWith("Daily summary") &&
          now - lookedAt < Duration.toMillis(wideEvery)
        );
      }),
      (thread) => watch(thread.id, now, true),
      { discard: true },
    );

    yield* lookForAddress(now);
  });

  return { pass, reportWaiting };
});

/** The watcher running for as long as the layer lives. What waits goes on a loop of its own, so a slow list never holds up a reply. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const watcher = yield* make;

    for (const look of [watcher.pass, watcher.reportWaiting])
      yield* Effect.forkScoped(
        Effect.forever(
          look.pipe(
            Effect.catchCause(() => Effect.void),
            Effect.andThen(Effect.sleep(every)),
          ),
        ),
      );
  }),
);
