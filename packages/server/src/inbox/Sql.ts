/**
 * The Inbox service over SQL: the one Plannotator client. It sends through
 * the primary door (a worker's machine, over the channel), and routes every
 * reply he writes there so none is lost or delivered twice.
 *
 * - `ingest` claims the reply's message id in `inbox_routed` first; a second
 *   copy, from the same door or another, is a `Duplicate`. The reply then
 *   goes to the first target of `route.ts`'s plan that takes it: the held
 *   question it answers, the session that asked, the work's coordinator, the
 *   thread's coordinator, General. A delivery that dies frees the claim
 *   again, so the same reply sent a second time is delivered. A reply that
 *   names the session that posted in its thread (one Upkeep didn't send into)
 *   links the thread to it, once, so it goes there, or through that session's
 *   owner chain when it has ended.
 * - `markHandled` claims the replies the replaced Upkeep had handled, at the
 *   switch, with `imported` as where they went, so each is a `Duplicate` too.
 * - Held's changes are reacted to: an urgent item, any permission that blocks
 *   a session, and an item that names a standing thread is sent by itself,
 *   and a sent item that was answered
 *   elsewhere, superseded or withdrawn has its Inbox question withdrawn once.
 *   Both are caught up on start, and a send or withdraw that found the door
 *   away or its Plannotator down is tried again when the door is back and,
 *   while it waits, every minute at first and then less often, to every ten.
 * - A permission goes in its work's own thread, else one of its own, which
 *   alone is archived with its card. A thread is never asked a card in words
 *   it has had, or the Inbox would answer two commands with one. Words about a
 *   permission still open neither allow nor deny it: they go to its
 *   coordinator (General when that one is waiting on it), and a card they
 *   closed is asked again.
 * - A reply can answer several held questions at once: its answers are keyed
 *   `<asking message>/<question key>`, and each goes to the item that message
 *   asked. A permission's "Allow for" is one Inbox choice per scope. A choice
 *   picked with a note passes the note as the answer's text, and a verdict on
 *   a guided review (`<message>/verdict`) answers Approve or the item's way of
 *   sending the change back, with the comments. Words that answer no card and
 *   name no choice of an item that has choices are a comment: the card stays
 *   open and the reply goes on to the next target. A card a repeated send
 *   joined (the door answers with the earlier card's message) is marked sent
 *   on each item, so one answer on it settles every open item sharing it, and
 *   its question is withdrawn only once none of them is open.
 *
 * Log rows (`talk`, none of them notable but `The user replied`): sends, replies,
 * and the door change. Rows are written after the write they describe.
 */
import {
  CoordinatorId,
  HeldId,
  InboxMessageId,
  InboxThreadId,
  MachineId,
  SessionId,
  WorkId,
} from "@upkeep/api/ids";
import type { KeyedInboxSend } from "@upkeep/api/channel";
import { machinesCoordinator } from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { AnswerHeld, Held, InboxPayload } from "@upkeep/api/held/Schema";
import { pulledBackLine, recordedLine } from "@upkeep/api/held/Schema";
import { literal, plainSentence } from "@upkeep/api/held/permission-format";
import { threadLinks } from "@upkeep/api/held/links";
import * as HeldService from "@upkeep/api/held/Service";
import {
  type Door,
  DoorNotFound,
  type DoorRef,
  type IncomingReply,
  InboxUnreachable,
  type MarkHandled,
  Routed,
  type Send,
  type SendHeld,
  type Sent,
  type Thread,
  type ThreadFilter,
  ThreadNotFound,
  verdictKey,
  type Withdraw,
} from "@upkeep/api/inbox/Schema";
import { Service } from "@upkeep/api/inbox/Service";
import type { NewEntry } from "@upkeep/api/log/Schema";
import * as Log from "@upkeep/api/log/Service";
import * as Machines from "@upkeep/api/machines/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import * as Work from "@upkeep/api/work/Service";
import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  Struct,
} from "effect";
import type { RpcClientError } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { Channel, type WorkerClient } from "../machines/Channel.ts";
import { answerLabel, isStanding, scopeOfLabel } from "../held/permission.ts";
import { newId } from "../store/ids.ts";
import { choiceOfVerdict, splitAnswer } from "./answer.ts";
import { takesWords } from "../held/stopped.ts";
import { askedAs, promptOf, sameCard, threadName, withNote } from "./card.ts";
import { inboxAddress, learnInboxAddress, promptThread } from "./address.ts";
import {
  aboutOf,
  plan,
  type RouteState,
  type SentRef,
  Target,
} from "./route.ts";
import { Finished, make as makeWaiting } from "./waiting.ts";

interface ThreadRow {
  readonly id: string;
  readonly subject: string;
  readonly coordinator: string | null;
  readonly work: string | null;
  readonly session: string | null;
  readonly door: string;
  /** 1 for a thread started for one permission. */
  readonly permission_only: number | null;
}

interface SentRow {
  readonly key: string;
  readonly thread: string;
  readonly message: string;
  readonly held: string | null;
  readonly session: string | null;
  readonly coordinator: string | null;
  readonly withdrawn: number;
  readonly at: string;
}

/** A send or withdraw that found its door away, and when it is next tried. */
interface Waiting {
  readonly held: HeldId;
  readonly door: MachineId | "any-door";
  /** How many times it has been tried again. */
  readonly tries: number;
  readonly due: number;
}

const encodeRouted = Schema.encodeSync(Schema.fromJsonString(Routed));

const general = CoordinatorId.make("general");

/** A door that didn't answer: no client, or the link dropped under a call. */
class Dropped extends Schema.TaggedError<Dropped>()("Dropped", {}) {}

/** A value with its fields writable, to build up field by field. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const toThread = (row: ThreadRow): Thread => {
  const thread: Mutable<Thread> = {
    id: InboxThreadId.make(row.id),
    subject: row.subject,
    door: MachineId.make(row.door),
  };

  if (row.coordinator !== null)
    thread.coordinator = CoordinatorId.make(row.coordinator);

  if (row.work !== null) thread.work = WorkId.make(row.work);

  if (row.session !== null) thread.session = SessionId.make(row.session);

  return thread;
};

const toSentRef = (row: SentRow): SentRef => ({
  message: InboxMessageId.make(row.message),
  held: row.held === null ? undefined : HeldId.make(row.held),
  session: row.session === null ? undefined : SessionId.make(row.session),
  coordinator:
    row.coordinator === null ? undefined : CoordinatorId.make(row.coordinator),
});

/** What he said about a permission that is still open, and whether saying it closed the card. */
interface Asking {
  readonly item: Held;
  readonly message: InboxMessageId;
  readonly words: string;
  readonly closed: boolean;
}

/** A reply's own words, without the list of answers the Inbox writes for a card's reply. */
const typedWords = (text: string) =>
  /^Answered \d+ questions?\./.test(text) ? "" : text;

/** How a thread being sent into is recorded; `card` is a permission's, as it goes, and `standing` says the thread is the one an item's subject names. */
interface Posting {
  readonly subject: string;
  readonly card?: string;
  readonly standing?: boolean;
}

const clip = (text: string, length: number) =>
  text.length > length ? text.slice(0, length) : text;

/** A Daily summary's thread, by its subject. */
const isSummary = (subject: string) => subject.startsWith("Daily summary");

/** Which thread and message a reply is, so whoever it wakes can read the thread and answer there. */
const whereWritten = (reply: IncomingReply, subject: string | undefined) => [
  `Plannotator Inbox reply${subject === undefined || subject === reply.thread ? "" : ` in "${subject}"`} (thread_id: ${reply.thread}, reply_to: ${reply.message})`,
  ...(subject !== undefined && isSummary(subject)
    ? [
        "To undo something it lists, revert the commit and treat that like any fix: the coordinator that owns the repository does that.",
      ]
    : []),
];

/** The reply's text, with where it was written above it and any question answers listed under it. */
const wakeMessage = (
  reply: IncomingReply,
  notes: ReadonlyArray<string>,
  subject: string | undefined,
) => {
  const answers = Object.entries(reply.answers).map(
    ([key, value]) => `- ${key}: ${value}`,
  );

  const body = [
    ...(notes.length === 0 ? [] : [`Note: ${notes.join("; ")}`, ""]),
    reply.text,
    ...(answers.length === 0 ? [] : ["", "Answers:", ...answers]),
  ]
    .join("\n")
    .trim();

  return [
    ...whereWritten(reply, subject),
    "",
    body === "" ? "(an empty reply)" : body,
  ].join("\n");
};

const logEntry = (
  text: string,
  links: {
    readonly key?: string;
    readonly notable?: boolean;
    readonly coordinator?: CoordinatorId | undefined;
    readonly work?: WorkId | undefined;
    readonly session?: SessionId | undefined;
  },
): NewEntry => {
  const entry: Mutable<NewEntry> = {
    kind: "talk",
    text,
    notable: links.notable ?? false,
    level: "info",
  };

  if (links.key !== undefined) entry.key = links.key;

  if (links.coordinator !== undefined) entry.coordinator = links.coordinator;

  if (links.work !== undefined) entry.work = links.work;

  if (links.session !== undefined) entry.session = links.session;

  return entry;
};

/** What Decisions did with an inbound answer, in words for the agent. `told` is a line for him, when his answer came too late to count. `standing` is the late answer as a standing rule the owning coordinator is to set up, with the line that says so, to tell him only once that coordinator has been woken. */
type Taken =
  | { readonly taken: true }
  | {
      readonly note: string;
      readonly told?: string;
      readonly standing?: {
        readonly coordinator: CoordinatorId;
        readonly told: string;
      };
    };

/** An answer that wasn't taken, with the card it was for. */
type Late = Exclude<Taken, { readonly taken: true }> & {
  readonly card: InboxMessageId;
};

/** The message that asked what an answer's key is for: `<message>/<question>`. */
const askedBy = (key: string) => key.split("/", 1)[0] ?? key;

/** Where an answer was given, as a person would say it. */
const sourceWords = (from: string) =>
  Match.value(from).pipe(
    Match.when("dashboard", () => "the dashboard"),
    Match.when("inbox", () => "the Inbox"),
    Match.when("session", () => "a session"),
    Match.when("cli", () => "the command line"),
    Match.orElse((other) => other),
  );

export const layerSql = Layer.effectContext(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const log = yield* Log.Service;
    const machines = yield* Machines.Service;
    const channel = yield* Channel;
    const coordinators = yield* Coordinators.Service;
    const work = yield* Work.Service;
    const sessions = yield* Sessions.Service;
    const held = yield* HeldService.Service;
    const waitingLists = yield* makeWaiting(sql, held);

    const sending = yield* Semaphore.make(1);

    const threadRow = (id: string) =>
      sql<ThreadRow>`SELECT * FROM inbox_threads WHERE id = ${id}`.pipe(
        Effect.map((rows) => rows[0]),
        Effect.orDie,
      );

    const readDoors = Effect.gen(function* () {
      const all = yield* machines.list();

      const primaryRows = yield* sql<{
        readonly machine: string;
      }>`SELECT machine FROM inbox_primary WHERE id = 1`.pipe(Effect.orDie);

      const set = primaryRows[0]?.machine;

      const connected = new Set<string>(
        all.filter((machine) => machine.connected).map((machine) => machine.id),
      );

      const reachable = all
        .filter(
          (machine) =>
            machine.connected &&
            machine.capabilities.tools.includes("plannotator"),
        )
        .map((machine) => machine.id)
        .toSorted();

      const ids = new Set<string>(reachable);

      if (set !== undefined) ids.add(set);

      const primary = set ?? reachable[0];

      return [...ids].toSorted().map((machine): Door => ({
        machine: MachineId.make(machine),
        primary: machine === primary,
        reachable: connected.has(machine),
      }));
    });

    const doors = Effect.fn("Inbox.doors")(() => readDoors);

    const setPrimary = Effect.fn("Inbox.setPrimary")(function* (
      input: DoorRef,
    ) {
      const machine = yield* machines
        .get({ machine: input.machine })
        .pipe(
          Effect.catchTag("MachineNotFound", () =>
            Effect.fail(new DoorNotFound({ machine: input.machine })),
          ),
        );

      if (!machine.capabilities.tools.includes("plannotator"))
        return yield* new DoorNotFound({ machine: input.machine });

      yield* sql`INSERT INTO inbox_primary (id, machine) VALUES (1, ${input.machine})
        ON CONFLICT (id) DO UPDATE SET machine = excluded.machine`.pipe(
        Effect.orDie,
      );

      yield* log.append({
        kind: "system",
        text: `Inbox door is now ${input.machine}`,
        notable: true,
        level: "info",
      });

      const found = (yield* readDoors).find(
        (door) => door.machine === input.machine,
      );

      return (
        found ?? {
          machine: input.machine,
          primary: true,
          reachable: machine.connected,
        }
      );
    });

    /** One call on a machine's door: no client, or a dropped link, is retried 3 times a second apart, then unreachable. */
    const callDoor = <A>(
      machine: MachineId,
      call: (
        client: WorkerClient,
      ) => Effect.Effect<A, InboxUnreachable | RpcClientError.RpcClientError>,
    ) =>
      Effect.gen(function* () {
        const client = yield* channel.worker(machine);

        if (Option.isNone(client)) return yield* new Dropped();

        return yield* call(client.value).pipe(
          Effect.catchTag("RpcClientError", () => Effect.fail(new Dropped())),
        );
      }).pipe(
        Effect.retry({
          schedule: Schedule.spaced("1 second"),
          times: 3,
          while: (error) => error instanceof Dropped,
        }),
        Effect.catchTag("Dropped", () =>
          Effect.fail(
            new InboxUnreachable({
              door: machine,
              message: `The ${machine} Inbox door isn't answering`,
            }),
          ),
        ),
      );

    /** A card can't wait on an address, so one that can't be kept is only logged. */
    const keepAddress = (door: string, url: string) =>
      learnInboxAddress(door, url).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.catchCause((cause) =>
          Effect.logWarning("Couldn't keep the Inbox's address", cause),
        ),
      );

    /** Sends through the primary door and records the thread and the message. */
    const post = Effect.fn("Inbox.post")(function* (input: Send, as: Posting) {
      const primary = (yield* readDoors).find((door) => door.primary);

      if (primary === undefined)
        return yield* new InboxUnreachable({
          message: "No machine has an Inbox door",
        });

      if (!primary.reachable)
        return yield* new InboxUnreachable({
          door: primary.machine,
          message: `The ${primary.machine} Inbox door isn't connected`,
        });

      const key = input.key ?? (yield* newId("ibx"));

      const payload: KeyedInboxSend = { key, send: input };

      const sent = yield* callDoor(primary.machine, (client) =>
        client["worker.inboxSend"](payload),
      );

      // A card can't wait on this, so one that fails is only logged
      if (sent.url !== undefined) yield* keepAddress(primary.machine, sent.url);

      const at = DateTime.formatIso(yield* DateTime.now);

      // A new thread, or a send that landed in another one than it asked for
      // (a repeat asked again after its card was answered)
      const started = "subject" in input || sent.thread !== input.thread;

      // A repeat's thread is never the standing one: filed under its own
      // subject, so later sends still find the thread it left
      const subject =
        as.standing === true && "thread" in input && started
          ? `${as.subject} (asked again)`
          : as.subject;

      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            if (started)
              yield* sql`INSERT OR IGNORE INTO inbox_threads (id, subject, coordinator, work, session, door, permission_only)
                VALUES (${sent.thread}, ${subject}, ${input.coordinator ?? null},
                  ${input.work ?? null}, ${input.session ?? null}, ${primary.machine},
                  ${as.card === undefined ? null : 1})`;
            // A work's thread may be new here, or known only by a reply in
            // it, under its own id: Upkeep's door reads the ones it has named
            else if (as.card !== undefined)
              yield* sql`INSERT INTO inbox_threads (id, subject, coordinator, work, door, permission_only)
                VALUES (${sent.thread}, ${as.subject}, ${input.coordinator ?? null},
                  ${input.work ?? null}, ${primary.machine}, 0)
                ON CONFLICT (id) DO UPDATE SET
                  subject = CASE WHEN subject = id THEN excluded.subject ELSE subject END,
                  door = CASE WHEN subject = id THEN excluded.door ELSE door END,
                  coordinator = COALESCE(coordinator, excluded.coordinator),
                  work = COALESCE(work, excluded.work)`;

            yield* sql`INSERT OR IGNORE INTO inbox_sent (key, thread, message, held, session, coordinator, withdrawn, at, card)
              VALUES (${key}, ${sent.thread}, ${sent.message}, ${input.held ?? null},
                ${input.session ?? null}, ${input.coordinator ?? null}, 0, ${at},
                ${as.card ?? null})`;
          }),
        )
        .pipe(Effect.orDie);

      yield* log.append(
        logEntry(`Sent to the Inbox: ${as.subject}`, {
          coordinator: input.coordinator,
          work: input.work,
          session: input.session,
        }),
      );

      return { thread: sent.thread, message: sent.message } satisfies Sent;
    });

    /** `intoStanding` marks a send into a thread id as going to an item's standing thread. */
    const dispatch = Effect.fnUntraced(function* (
      input: Send,
      intoStanding = false,
    ) {
      if ("subject" in input) {
        const { standing, ...fresh } = input;

        if (standing === true) {
          const { subject, ...reply } = fresh;

          const [row] = yield* sql<ThreadRow>`SELECT * FROM inbox_threads
            WHERE subject = ${subject} ORDER BY id DESC LIMIT 1`.pipe(
            Effect.orDie,
          );

          if (row !== undefined) {
            const sent = yield* post(
              { ...reply, thread: InboxThreadId.make(row.id) },
              { subject, standing },
            ).pipe(
              Effect.catchTag("InboxUnreachable", (error) =>
                error.threadMissing === true
                  ? Effect.succeed(undefined)
                  : Effect.fail(error),
              ),
            );

            if (sent !== undefined) return sent;
          }
        }

        return yield* post(fresh, { subject: fresh.subject });
      }

      const existing = yield* threadRow(input.thread);

      if (existing === undefined)
        return yield* new ThreadNotFound({ thread: input.thread });

      return yield* post(input, {
        subject: existing.subject,
        standing: intoStanding,
      });
    });

    // A standing send reads the thread and then may start it, so it takes the
    // permit `sendHeld` holds: two at once would start two
    const send = Effect.fn("Inbox.send")(function* (input: Send) {
      return yield* "subject" in input && input.standing === true
        ? sending.withPermit(dispatch(input))
        : dispatch(input);
    });

    /** What Upkeep sent as this message, open, settled or withdrawn. */
    const sentCard = (message: string) =>
      sql<SentRow>`SELECT * FROM inbox_sent WHERE message = ${message}`.pipe(
        Effect.map(([row]) => (row === undefined ? undefined : toSentRef(row))),
        Effect.orDie,
      );

    /** Whether the held item behind a sent card is still open on his side; one that's gone isn't. */
    const isOpen = (card: string) =>
      held.get({ held: HeldId.make(card) }).pipe(
        Effect.map((found) => found.state === "open"),
        Effect.catchTag("HeldNotFound", () => Effect.succeed(false)),
      );

    /** The open held items marked sent with this message: a card a repeat joined settles every one of them. */
    const sharing = (message: string) =>
      held
        .list({})
        .pipe(
          Effect.map((items) =>
            items.filter((item) => item.sent?.message === message),
          ),
        );

    /**
     * The permission's card as this thread is to be asked it. One the same as
     * a card still open there is left alone, so the Inbox shares it; any other
     * gets a prompt the thread hasn't had, or the Inbox would hold it back as
     * a repeat and answer two commands with one.
     */
    const worded = (thread: string, card: string, again: boolean) =>
      Effect.gen(function* () {
        const rows = yield* sql<{
          readonly card: string;
          readonly held: string;
          readonly withdrawn: number;
        }>`SELECT card, held, withdrawn FROM inbox_sent
          WHERE thread = ${thread} AND card IS NOT NULL AND held IS NOT NULL
          ORDER BY at, key`.pipe(Effect.orDie);

        if (!again)
          for (const row of rows)
            if (
              row.withdrawn === 0 &&
              sameCard(card, row.card) &&
              (yield* isOpen(row.held))
            )
              return row.card;

        return askedAs(card, new Set(rows.map((row) => promptOf(row.card))), {
          again,
        });
      });

    /** The thread nearest a permission that has none: one its turn names, else one its session or a session above it posted in. */
    const nearestThread = (item: Held) =>
      Effect.gen(function* () {
        for (const named of item.permission?.refs?.threads ?? []) {
          const [row] = yield* sql<ThreadRow>`SELECT * FROM inbox_threads
            WHERE (id = ${named} OR id IN
                (SELECT thread FROM inbox_sent WHERE message = ${named}))
              AND COALESCE(permission_only, 0) = 0`.pipe(Effect.orDie);

          if (row !== undefined) return row;
        }

        let session = item.about.session;

        for (let hops = 0; hops < 4 && session !== undefined; hops++) {
          const [row] = yield* sql<ThreadRow>`SELECT * FROM inbox_threads
            WHERE session = ${session} AND COALESCE(permission_only, 0) = 0
            ORDER BY id DESC LIMIT 1`.pipe(Effect.orDie);

          if (row !== undefined) return row;

          session = yield* sessions.ownerOf({ session }).pipe(
            Effect.map((owner) => owner.parent),
            Effect.catchTag("SessionNotFound", () => Effect.succeed(undefined)),
          );
        }

        return undefined;
      });

    /** What a permission's card says about not being in its work's thread. */
    const ownThread = (item: Held, missing: boolean, shared = false) =>
      Effect.gen(function* () {
        const near = item.permission?.nearThread;

        if (
          !missing &&
          item.permission?.workTitle !== undefined &&
          near !== undefined
        )
          return `This work has no Inbox thread yet. The nearest is ${threadLinks(literal(near.title), near.thread, item.permission.inboxUrl)}.`;

        const why = missing
          ? "The work's Inbox thread couldn't be found"
          : item.permission?.workTitle === undefined
            ? "The piece of work isn't certain"
            : "This work has no Inbox thread yet";

        const nearest = yield* nearestThread(item);

        // Its address is that of the Inbox that holds it
        const inboxUrl =
          nearest === undefined
            ? undefined
            : yield* inboxAddress(nearest.door).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
                Effect.orDie,
              );

        return `${why}${shared ? "." : ", so this has a thread of its own."}${
          nearest === undefined
            ? ""
            : ` Closest thread: ${threadLinks(threadName(nearest.id, nearest.subject), nearest.id, inboxUrl)}`
        }`;
      });

    const permissionLinks = (item: Held) => {
      const links: Mutable<
        Pick<Send, "held" | "coordinator" | "work" | "agentName">
      > = {
        held: item.id,
        coordinator: item.coordinator,
        agentName: item.permission?.sessionTitle ?? "Upkeep",
      };

      if (item.about.work !== undefined) links.work = item.about.work;

      return links;
    };

    /**
     * A permission goes in its work's own thread, else the one its work's
     * permissions are asked in, else one of its own. It's linked to no
     * session: a reply that answers nothing there is the work's or the
     * coordinator's, not for the session that's waiting.
     */
    const sendPermission = (item: Held, payload: InboxPayload) =>
      Effect.gen(function* () {
        const context = item.permission;
        const workThread = context?.workThread ?? payload.thread;

        // Only for a prompt the server placed with its work
        const shared =
          workThread !== undefined ||
          context?.asker === undefined ||
          item.about.work === undefined
            ? undefined
            : yield* promptThread(item.about.work).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
                Effect.orDie,
              );

        const thread = workThread ?? shared;

        if (thread !== undefined) {
          const body = yield* worded(
            thread,
            shared === undefined
              ? payload.body
              : withNote(payload.body, yield* ownThread(item, false, true)),
            false,
          );

          const sent = yield* post(
            {
              thread: InboxThreadId.make(thread),
              body,
              ...permissionLinks(item),
            },
            { subject: context?.workTitle ?? payload.subject, card: body },
          ).pipe(
            Effect.catchTag("InboxUnreachable", (error) =>
              error.threadMissing === true
                ? Effect.succeed(undefined)
                : Effect.fail(error),
            ),
          );

          if (sent !== undefined) return sent;
        }

        const subject =
          context === undefined
            ? payload.subject
            : `Permission: ${plainSentence(context.sentence)}`;

        const body =
          context === undefined
            ? payload.body
            : withNote(
                payload.body,
                yield* ownThread(item, workThread !== undefined),
              );

        return yield* post(
          { subject, body, ...permissionLinks(item) },
          { subject, card: body },
        );
      });

    const sendHeld = Effect.fn("Inbox.sendHeld")(function* (input: SendHeld) {
      return yield* sending.withPermit(
        Effect.gen(function* () {
          const item = yield* held.get({ held: input.held });

          if (item.sent !== undefined) return item.sent satisfies Sent;

          // The Inbox's card doesn't draw a pull request's title and text yet,
          // and an Approve there would be of something unseen
          if (
            item.permission?.pull === true ||
            (item.kind === "review" &&
              (yield* held.detail({ held: input.held }))?.pull !== undefined)
          )
            return yield* new InboxUnreachable({
              message:
                "A pull request is answered on the dashboard: the Inbox doesn't draw it yet",
            });

          const payload = yield* held.inboxPayload({ held: input.held });

          const links: Mutable<
            Pick<Send, "body" | "held" | "coordinator" | "work" | "session">
          > = {
            body: payload.body,
            held: input.held,
            coordinator: item.coordinator,
          };

          if (item.about.work !== undefined) links.work = item.about.work;

          if (item.about.session !== undefined)
            links.session = item.about.session;

          const fresh: Send =
            item.about.thread === undefined
              ? { subject: payload.subject, ...links }
              : { subject: item.about.thread, standing: true, ...links };

          const sent = yield* item.kind === "permission"
            ? sendPermission(item, payload)
            : (payload.thread === undefined
                ? dispatch(fresh)
                : dispatch(
                    {
                      thread: InboxThreadId.make(payload.thread),
                      ...links,
                    },
                    item.about.thread !== undefined,
                  ).pipe(
                    Effect.catchTag("ThreadNotFound", () => dispatch(fresh)),
                  )
              ).pipe(
                Effect.catchTag("ThreadNotFound", (error) => Effect.die(error)),
              );

          yield* held.markSent({
            held: input.held,
            thread: sent.thread,
            message: sent.message,
          });

          return sent;
        }),
      );
    });

    /** His words closed a permission's card in the Inbox: it's asked again in the same thread, for every item still open on it. */
    const askAgain = (message: InboxMessageId) =>
      sending
        .withPermit(
          Effect.gen(function* () {
            const open = (yield* sharing(message)).filter(
              (item) => item.state === "open" && item.kind === "permission",
            );

            const [first] = open;

            if (first?.sent === undefined) return;

            const thread = first.sent.thread;
            const payload = yield* held.inboxPayload({ held: first.id });
            const body = yield* worded(thread, payload.body, true);

            const sent = yield* post(
              { thread, body, ...permissionLinks(first) },
              {
                subject: first.permission?.workTitle ?? payload.subject,
                card: body,
              },
            );

            for (const item of open)
              yield* held.markSent({
                held: item.id,
                thread: sent.thread,
                message: sent.message,
                replace: true,
              });

            yield* sql`UPDATE inbox_sent SET withdrawn = 1 WHERE message = ${message}`.pipe(
              Effect.orDie,
            );
          }),
        )
        .pipe(
          Effect.catchTags({
            HeldNotFound: () => Effect.void,
            InboxUnreachable: (error) =>
              Effect.logWarning(
                `A permission's card wasn't asked again: ${error.message}`,
              ),
          }),
        );

    const withdraw = Effect.fn("Inbox.withdraw")(function* (input: Withdraw) {
      const row = yield* threadRow(input.thread);

      if (row === undefined)
        return yield* new ThreadNotFound({ thread: input.thread });

      yield* callDoor(MachineId.make(row.door), (client) =>
        client["worker.inboxWithdraw"](input),
      );

      yield* sql`UPDATE inbox_sent SET withdrawn = 1 WHERE message = ${input.message}`.pipe(
        Effect.orDie,
      );
    });

    /** Wakes the coordinator's current session, or leaves it a message to find when it has none or can't be woken. Nothing when it can't be reached at all. */
    const toCoordinator = (
      id: CoordinatorId,
      message: string,
      hops = 0,
    ): Effect.Effect<CoordinatorId | undefined> =>
      Effect.gen(function* () {
        const found = yield* coordinators
          .get({ coordinator: id })
          .pipe(
            Effect.catchTag("CoordinatorNotFound", () =>
              Effect.succeed(undefined),
            ),
          );

        if (found === undefined) return undefined;

        if (found.state === "retired")
          return found.successor === undefined || hops >= 3
            ? undefined
            : yield* toCoordinator(found.successor, message, hops + 1);

        const woken =
          found.session === undefined
            ? false
            : yield* sessions
                .wake({ session: found.session, reason: "reply", message })
                .pipe(
                  Effect.as(true),
                  Effect.catchTag(
                    ["SessionNotFound", "SessionEnded", "NoRunner"],
                    () => Effect.succeed(false),
                  ),
                );

        if (woken) return id;

        return yield* coordinators
          .send({ kind: "fyi", from: id, to: id, body: message })
          .pipe(
            Effect.as(id),
            Effect.catchTag(["CoordinatorNotFound", "CoordinatorRetired"], () =>
              Effect.succeed(undefined),
            ),
          );
      });

    /** Hands an answer from the Inbox to Decisions, or says why it wasn't taken. `asked` is the message that asked it: only its own entry of the reply answers it, else the reply's words. */
    const answerHeld = (
      id: HeldId,
      reply: IncomingReply,
      asked: InboxMessageId,
    ): Effect.Effect<Taken> =>
      Effect.gen(function* () {
        const item = yield* held.get({ held: id });

        const verdictOf = `${asked}/${verdictKey}`;

        // His verdict on a guided review that asked this item
        const verdict = reply.answers[verdictOf];

        const own = Object.entries(reply.answers).find(
          ([key]) => askedBy(key) === asked && key !== verdictOf,
        )?.[1];

        // Words that answer no card are a comment, unless they name a choice
        const typed = verdict === undefined && own === undefined;

        const value = own ?? reply.text;

        const { pick, note } = typed
          ? { pick: value.trim(), note: "" }
          : splitAnswer(value);

        const picked = item.choices.find(
          (choice) => choice.id === pick || choice.label === pick,
        );

        const scope =
          item.kind === "permission" ? scopeOfLabel(pick) : undefined;

        const verdictChoice =
          verdict === undefined
            ? undefined
            : choiceOfVerdict(verdict, item.choices, item.recommendation);

        const comments = reply.text.trim();

        const request: AnswerHeld | undefined =
          verdict !== undefined
            ? verdictChoice === undefined
              ? undefined
              : {
                  held: id,
                  from: "inbox",
                  choice: verdictChoice,
                  ...(verdict === "changes_requested" &&
                    comments !== "" && { text: comments }),
                }
            : scope !== undefined
              ? { held: id, from: "inbox", choice: "allow-for", scope }
              : picked !== undefined
                ? {
                    held: id,
                    from: "inbox",
                    choice: picked.id,
                    ...(note !== "" && { text: note }),
                  }
                : typed &&
                    item.choices.length > 0 &&
                    (item.state === "open" || item.kind === "permission") &&
                    // Typed words under an open card that takes them answer it
                    !(
                      item.state === "open" &&
                      takesWords(item) &&
                      value.trim() !== ""
                    )
                  ? undefined
                  : { held: id, from: "inbox", text: value };

        // Not a failed answer: the card is still open, and the words go on
        // to whoever owns the thread
        if (request === undefined)
          return {
            note:
              item.state === "open"
                ? `A comment on "${item.title}": its card is still open, so nothing was answered`
                : `A comment on "${item.title}", which was already settled`,
          } satisfies Taken;

        const said = verdictChoice ?? pick;

        // He answered in the card's own box, which closes it: a thread that is
        // more than this permission's gets no closing line as well
        if (
          item.kind === "permission" &&
          !typed &&
          request.choice !== undefined
        )
          yield* sql`UPDATE inbox_sent SET withdrawn = 1 WHERE message = ${asked}
            AND thread IN (SELECT id FROM inbox_threads
              WHERE COALESCE(permission_only, 0) = 0)`.pipe(Effect.orDie);

        return yield* held.answer(request).pipe(
          Effect.as<Taken>({ taken: true }),
          Effect.catchTag("AlreadyAnswered", (error) =>
            Effect.gen(function* () {
              const chosen = answerLabel(yield* held.get({ held: id }));
              const agent = error.answer.decidedBy;

              const where =
                agent === undefined
                  ? `in ${sourceWords(error.answer.from)}`
                  : `by the agent ${agent.name}`;

              // Only a strictly wider choice than the one that stood counts:
              // a narrower or equal one is just late. A lasting one is
              // already saved; a rule in the config is a coordinator's to make
              const wider =
                item.kind === "permission" &&
                isStanding(
                  scope !== undefined
                    ? { choice: "allow-for", scope }
                    : { choice: picked?.id },
                  error.answer,
                );

              const everywhere = picked?.id === "allow-everywhere";
              const standing = wider && (scope !== undefined || everywhere);

              const owner = everywhere ? machinesCoordinator : item.coordinator;

              const late = `Already answered ${where}: ${chosen ?? "answered"}. Your answer "${said}" came after it, so it didn't change that.${
                wider && !standing ? " It's saved for next time." : ""
              }`;

              // The same answer twice needs no line
              const same =
                item.kind === "permission" &&
                note === "" &&
                request.choice ===
                  (error.answer.picked ?? error.answer.choice) &&
                request.scope === error.answer.scope;

              return {
                note: `Decisions already had an answer from ${agent === undefined ? error.answer.from : `the agent ${agent.name}`}${
                  standing
                    ? ` (${chosen ?? "answered"}). The user then chose "${said}" on "${item.title}", a standing rule: make the wider config change and report done`
                    : ""
                }`,
                ...(!same && { told: late }),
                ...(standing && {
                  standing: {
                    coordinator: owner,
                    told: `${late} "${said}" is a standing rule, so it has been passed on to the ${owner} coordinator to set up.`,
                  },
                }),
              } satisfies Taken;
            }),
          ),
        );
      }).pipe(
        Effect.catchTags({
          HeldNotFound: () =>
            Effect.succeed({ note: "Decisions no longer has the question" }),
          HeldClosed: (error) =>
            Effect.succeed({
              note: `Decisions had closed the question (${error.state})`,
            }),
          InvalidAnswer: (error) =>
            Effect.succeed({
              note: `Decisions didn't take it as an answer: ${error.message}`,
            }),
        }),
      );

    /** What he said about a permission still open rather than answering it, when the reply is about this card. */
    const wordsAbout = (reply: IncomingReply, sent: SentRef) =>
      Effect.gen(function* () {
        if (sent.held === undefined) return undefined;

        const own = Object.entries(reply.answers).find(
          ([key]) =>
            askedBy(key) === sent.message &&
            key !== `${sent.message}/${verdictKey}`,
        )?.[1];

        // A reply that answers other questions, or is under another message,
        // isn't about this card
        if (
          own === undefined &&
          (Object.keys(reply.answers).length > 0 ||
            (reply.inReplyTo !== undefined && reply.inReplyTo !== sent.message))
        )
          return undefined;

        const ids = new Set([
          sent.held,
          ...(yield* sharing(sent.message)).map((each) => each.id),
        ]);

        const items = yield* Effect.forEach(ids, (id) =>
          held
            .get({ held: id })
            .pipe(
              Effect.catchTag("HeldNotFound", () => Effect.succeed(undefined)),
            ),
        );

        const item = items.find(
          (each) => each?.state === "open" && each.kind === "permission",
        );

        const words = (own ?? reply.text).trim();

        if (item === undefined || words === "") return undefined;

        const pick = own === undefined ? words : splitAnswer(own).pick;

        const picks =
          scopeOfLabel(pick) !== undefined ||
          item.choices.some(
            (choice) => choice.id === pick || choice.label === pick,
          );

        // Typed under a shared card whose first item is settled, even a
        // choice's name is words: it answers none of the others
        if (picks && (own !== undefined || items[0]?.state === "open"))
          return undefined;

        return {
          item,
          message: sent.message,
          words,
          closed: own !== undefined,
        } satisfies Asking;
      });

    /**
     * Hands his words about an open permission to its coordinator, or to
     * General when that one's own session is the one waiting, and asks the
     * card again when his words closed it.
     */
    const passOn = (reply: IncomingReply, asking: Asking) =>
      Effect.gen(function* () {
        const { item, message } = asking;

        const waiting = new Set(
          (yield* held.list({})).flatMap((each) =>
            each.state === "open" &&
            each.kind === "permission" &&
            each.about.session !== undefined
              ? [each.about.session]
              : [],
          ),
        );

        const blocked = (id: CoordinatorId) =>
          coordinators.get({ coordinator: id }).pipe(
            Effect.map(
              (found) =>
                found.session !== undefined && waiting.has(found.session),
            ),
            Effect.catchTag("CoordinatorNotFound", () => Effect.succeed(false)),
          );

        const own = yield* blocked(item.coordinator);
        const target = own ? general : item.coordinator;

        if (own && (item.coordinator === general || (yield* blocked(general))))
          yield* send({
            thread: InboxThreadId.make(reply.thread),
            replyTo: message,
            body: "General is waiting on a permission itself, so it can't answer until you allow or deny it, here or in Decisions.",
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `The Inbox line about General waiting wasn't sent: ${error._tag}`,
              ),
            ),
          );

        if (asking.closed) yield* askAgain(message);

        const body = [
          `The user wrote about a permission that is still waiting, so nothing was allowed or denied: "${item.title}".`,
          ...(target === item.coordinator
            ? []
            : [
                `It belongs to the ${item.coordinator} coordinator, whose own session is the one waiting, so it has come to you.`,
              ]),
          `Answer them in Inbox thread ${reply.thread}.`,
          "",
          asking.words,
        ].join("\n");

        const woken =
          (yield* toCoordinator(target, body)) ??
          (yield* toCoordinator(general, body));

        return woken === undefined
          ? yield* Effect.die(
              new Error("The General coordinator can't take a reply"),
            )
          : woken;
      });

    /** Tries the plan's targets in order; the first that takes the reply is where it went. What it has to tell him about an answer that came too late is added to `told`, by the card it was for. */
    const deliver = (
      reply: IncomingReply,
      state: RouteState,
      told: Map<InboxMessageId, Array<string>>,
    ) =>
      Effect.gen(function* () {
        const notes: Array<string> = [];

        const subject = (yield* threadRow(reply.thread))?.subject;

        // A reply can answer several questions at once, each entry keyed by
        // the message that asked it, whether or not that one is still open
        const asked = new Set(Object.keys(reply.answers).map(askedBy));

        const cards: Array<SentRef> = [];

        for (const message of asked) {
          const card = yield* sentCard(message);

          if (card !== undefined) cards.push(card);
        }

        const late: Array<Late> = [];

        const taken: Array<HeldId> = [];

        // A late answer that is a standing rule wakes the coordinator that
        // owns it, whatever else the reply did, and he is told it was passed
        // on only when that wake went through
        const woke = new Set<CoordinatorId>();

        const tell = (results: ReadonlyArray<Late>) =>
          Effect.gen(function* () {
            for (const coordinator of new Set(
              results.flatMap((result) =>
                result.standing === undefined
                  ? []
                  : [result.standing.coordinator],
              ),
            ))
              if (
                !woke.has(coordinator) &&
                (yield* toCoordinator(
                  coordinator,
                  wakeMessage(reply, notes, subject),
                )) !== undefined
              )
                woke.add(coordinator);

            for (const result of results) {
              const lines = told.get(result.card) ?? [];

              const line =
                result.standing !== undefined &&
                woke.has(result.standing.coordinator)
                  ? result.standing.told
                  : result.told;

              if (line !== undefined && !lines.includes(line))
                told.set(result.card, [...lines, line]);
            }
          });

        // What a card's answer did for each held item that shares it, noted
        // once, here
        const settle = (ids: Iterable<HeldId>, message: InboxMessageId) =>
          Effect.gen(function* () {
            for (const id of ids) {
              const result = yield* answerHeld(id, reply, message);

              if ("taken" in result) {
                taken.push(id);
                continue;
              }

              late.push({ ...result, card: message });

              if (!notes.includes(result.note)) notes.push(result.note);
            }
          });

        // Words about a permission still open answer nothing on its card
        const asking: Array<Asking> = [];

        for (const sent of cards) {
          if (sent.held === undefined) continue;

          const words = yield* wordsAbout(reply, sent);

          if (words !== undefined) {
            asking.push(words);
            continue;
          }

          // A card a repeat joined is shared by every open item marked sent
          // with its message: one answer settles each of them
          yield* settle(
            new Set([
              sent.held,
              ...(yield* sharing(sent.message)).map((each) => each.id),
            ]),
            sent.message,
          );
        }

        const under = asked.size === 0 ? aboutOf(state) : undefined;

        if (under !== undefined) {
          const words = yield* wordsAbout(reply, under);

          if (words !== undefined) asking.push(words);
        }

        yield* tell(late);

        const toRouted = (coordinator: CoordinatorId | undefined) =>
          coordinator === undefined
            ? undefined
            : Routed.cases.Coordinator.make({ coordinator });

        /** Sends what is left of a reply to the first target that takes it. */
        const onward = (
          heard: IncomingReply,
          heardNotes: ReadonlyArray<string>,
          targets: ReadonlyArray<Target>,
        ) =>
          Effect.gen(function* () {
            const attempt = (
              target: Target,
            ): Effect.Effect<Routed | undefined> =>
              Target.match(target, {
                Held: ({ held: id, message }) =>
                  answerHeld(id, heard, message).pipe(
                    Effect.flatMap(
                      (result): Effect.Effect<Routed | undefined> => {
                        if ("taken" in result)
                          return sharing(message).pipe(
                            Effect.flatMap((others) =>
                              settle(
                                others
                                  .map((each) => each.id)
                                  .filter((other) => other !== id),
                                message,
                              ),
                            ),
                            Effect.as(Routed.cases.Held.make({ held: id })),
                          );

                        if (!notes.includes(result.note))
                          notes.push(result.note);

                        return tell([{ ...result, card: message }]).pipe(
                          Effect.map(() =>
                            result.standing !== undefined &&
                            woke.has(result.standing.coordinator)
                              ? Routed.cases.Coordinator.make({
                                  coordinator: result.standing.coordinator,
                                })
                              : undefined,
                          ),
                        );
                      },
                    ),
                  ),
                Session: ({ session }) =>
                  sessions
                    .wake({
                      session,
                      reason: "reply",
                      message: wakeMessage(heard, heardNotes, subject),
                    })
                    .pipe(
                      Effect.as(Routed.cases.Session.make({ session })),
                      Effect.catchTag(
                        ["SessionNotFound", "SessionEnded", "NoRunner"],
                        () => Effect.succeed(undefined),
                      ),
                    ),
                Work: ({ work: id }) =>
                  work.ownerOf({ work: id }).pipe(
                    Effect.flatMap((owner) =>
                      toCoordinator(
                        owner.coordinator,
                        wakeMessage(heard, heardNotes, subject),
                      ),
                    ),
                    Effect.catchTag("WorkNotFound", () =>
                      Effect.succeed(undefined),
                    ),
                    Effect.map(toRouted),
                  ),
                Coordinator: ({ coordinator }) =>
                  toCoordinator(
                    coordinator,
                    wakeMessage(heard, heardNotes, subject),
                  ).pipe(Effect.map(toRouted)),
                General: () =>
                  toCoordinator(
                    general,
                    wakeMessage(heard, heardNotes, subject),
                  ).pipe(
                    Effect.flatMap((coordinator) =>
                      coordinator === undefined
                        ? Effect.die(
                            new Error(
                              "The General coordinator can't take a reply",
                            ),
                          )
                        : Effect.succeed(
                            Routed.cases.Coordinator.make({ coordinator }),
                          ),
                    ),
                  ),
              });

            for (const target of targets) {
              const routed = yield* attempt(target);

              if (routed !== undefined) return routed;
            }

            return yield* Effect.die(new Error("A reply's plan had no target"));
          });

        // The answers that belong to no held card: a coordinator's own question
        const heldCards = new Set<string>(
          cards.flatMap((card) =>
            card.held === undefined ? [] : [card.message],
          ),
        );

        const rest = Object.entries(reply.answers).filter(
          ([key]) => !heldCards.has(askedBy(key)),
        );

        let passed: CoordinatorId | undefined;

        for (const each of asking) passed = yield* passOn(reply, each);

        // They still go where they would have, however the cards were dealt with
        if (rest.length > 0 && (taken.length > 0 || asking.length > 0)) {
          const other = cards.find((card) => card.held === undefined);

          yield* onward(
            Struct.assign(reply, {
              text: typedWords(reply.text),
              answers: Object.fromEntries(rest),
            }),
            [],
            plan({
              thread: state.thread,
              asker: state.asker,
              answered: other,
              open: [],
            }),
          );
        }

        const first = taken[0];

        if (first !== undefined) return Routed.cases.Held.make({ held: first });

        const [woken] = woke;

        const heard = passed ?? woken;

        if (heard !== undefined)
          return Routed.cases.Coordinator.make({ coordinator: heard });

        // Entries have answered every card they can by now, so a reply that
        // has any goes on as words, which never settle another card
        const about =
          cards.find((card) => card.message === state.answered?.message) ??
          cards[0] ??
          state.answered;

        return yield* onward(
          reply,
          notes,
          plan(
            asked.size === 0
              ? state
              : {
                  thread: state.thread,
                  asker: state.asker,
                  answered: about && { ...about, held: undefined },
                  open: [],
                },
          ),
        );
      });

    const ingest = Effect.fn("Inbox.ingest")(function* (reply: IncomingReply) {
      const at = DateTime.formatIso(yield* DateTime.now);

      const claimed = yield* sql<{
        readonly message: string;
      }>`INSERT OR IGNORE INTO inbox_routed (message, door, routed, at)
        VALUES (${reply.message}, ${reply.door}, '', ${at}) RETURNING message`.pipe(
        Effect.orDie,
      );

      if (claimed.length === 0)
        return Routed.cases.Duplicate.make({ message: reply.message });

      const outcome = yield* Effect.gen(function* () {
        yield* sql`INSERT OR IGNORE INTO inbox_threads (id, subject, session, door)
          VALUES (${reply.thread}, ${reply.thread}, ${reply.session ?? null}, ${reply.door})`.pipe(
          Effect.orDie,
        );

        // A thread Upkeep didn't start is linked to the session that posted
        // in it, once, and never over a link Upkeep gave it: a permission's
        // card in such a thread (permission_only 0) links it to no session
        if (reply.session !== undefined)
          yield* sql`UPDATE inbox_threads SET session = ${reply.session}
            WHERE id = ${reply.thread} AND session IS NULL
              AND (permission_only = 0
                OR (coordinator IS NULL AND work IS NULL))`.pipe(Effect.orDie);

        const thread = yield* threadRow(reply.thread);

        // Its owner chain stands in for the work and coordinator a thread
        // sent through Upkeep has, for when the session itself has ended
        const owner =
          thread?.session != null &&
          (thread.coordinator === null || thread.work === null)
            ? yield* sessions
                .ownerOf({ session: SessionId.make(thread.session) })
                .pipe(Effect.option)
            : Option.none();

        // ...and is kept on the thread, so it's listed under that work and
        // coordinator like a thread Upkeep sent. A work the session only
        // gained later is filled in on a later reply, never over one the
        // thread has, nor under another coordinator than the thread's.
        if (Option.isSome(owner))
          yield* sql`UPDATE inbox_threads SET
            coordinator = COALESCE(coordinator, ${owner.value.coordinator}),
            work = COALESCE(work, ${owner.value.work ?? null})
            WHERE id = ${reply.thread}
              AND (coordinator IS NULL OR coordinator = ${owner.value.coordinator})`.pipe(
            Effect.orDie,
          );

        const sent = yield* sql<SentRow>`SELECT * FROM inbox_sent
          WHERE thread = ${reply.thread} AND withdrawn = 0 ORDER BY at, key`.pipe(
          Effect.orDie,
        );

        const answered =
          reply.inReplyTo === undefined
            ? undefined
            : yield* sentCard(reply.inReplyTo);

        const open: Array<SentRef> = [];

        for (const row of sent) {
          if (row.held === null) continue;

          const found = yield* held.get({ held: HeldId.make(row.held) }).pipe(
            Effect.map(
              (item) =>
                item.state === "open" &&
                // A reply under another message isn't about a permission
                (item.kind !== "permission" ||
                  reply.inReplyTo === undefined ||
                  reply.inReplyTo === row.message),
            ),
            Effect.catchTag("HeldNotFound", () => Effect.succeed(false)),
          );

          if (found) open.push(toSentRef(row));
        }

        const asker =
          reply.asker === undefined
            ? undefined
            : {
                session: reply.asker,
                coordinator: yield* sessions
                  .ownerOf({ session: reply.asker })
                  .pipe(
                    Effect.map((owner) => owner.coordinator),
                    Effect.catchTag("SessionNotFound", () =>
                      Effect.succeed(undefined),
                    ),
                  ),
              };

        const state: RouteState = {
          asker,
          thread: {
            work:
              thread?.work != null
                ? WorkId.make(thread.work)
                : thread?.coordinator != null &&
                    thread.coordinator !==
                      Option.getOrUndefined(owner)?.coordinator
                  ? undefined
                  : Option.getOrUndefined(owner)?.work,
            session:
              thread?.session == null
                ? undefined
                : SessionId.make(thread.session),
            coordinator:
              thread?.coordinator != null
                ? CoordinatorId.make(thread.coordinator)
                : Option.getOrUndefined(owner)?.coordinator,
          },
          answered,
          open,
        };

        const told = new Map<InboxMessageId, Array<string>>();

        const delivered = yield* deliver(reply, state, told);

        yield* sql`UPDATE inbox_routed SET routed = ${encodeRouted(delivered)}
          WHERE message = ${reply.message}`.pipe(Effect.orDie);

        return { delivered, told };
      }).pipe(
        Effect.onError(() =>
          sql`DELETE FROM inbox_routed WHERE message = ${reply.message}`.pipe(
            Effect.ignore,
          ),
        ),
      );

      const routed = outcome.delivered;

      // What happened to an answer that came too late is told under its own
      // card, once the reply is safely delivered: a door that's away loses
      // the line but never the reply
      for (const [card, lines] of outcome.told)
        yield* send({
          thread: InboxThreadId.make(reply.thread),
          replyTo: card,
          body: lines.join("\n\n"),
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              `The Inbox line about a late answer wasn't sent: ${error._tag}`,
            ),
          ),
        );

      const text = reply.text.trim();

      const links = Routed.match(routed, {
        Held: () => ({}),
        Session: ({ session }) => ({ session }),
        Coordinator: ({ coordinator }) => ({ coordinator }),
        Duplicate: () => ({}),
      });

      yield* log.append(
        logEntry(
          `The user replied in the Inbox: ${clip(
            text === ""
              ? Object.values(reply.answers).join(", ") || "(an answer)"
              : text,
            120,
          )}`,
          { key: `inbox:reply:${reply.message}`, notable: true, ...links },
        ),
      );

      return routed;
    });

    const markHandled = Effect.fn("Inbox.markHandled")(function* (
      input: MarkHandled,
    ) {
      const at = DateTime.formatIso(yield* DateTime.now);
      let marked = 0;

      // Claimed as `ingest` claims a reply, so a later copy is a Duplicate;
      // `imported` stands where the target would, as it went nowhere here
      for (const message of new Set(input.messages)) {
        const claimed = yield* sql<{
          readonly message: string;
        }>`INSERT OR IGNORE INTO inbox_routed (message, door, routed, at)
          VALUES (${message}, '', 'imported', ${at}) RETURNING message`.pipe(
          Effect.orDie,
        );

        marked += claimed.length;
      }

      return { marked };
    });

    const threads = Effect.fn("Inbox.threads")(function* (input: ThreadFilter) {
      if (input.answeredAt !== undefined)
        yield* keepAddress(input.answeredAt.door, input.answeredAt.url);

      const rows =
        yield* sql<ThreadRow>`SELECT * FROM inbox_threads WHERE ${sql.and([
          sql`1 = 1`,
          ...(input.coordinator === undefined
            ? []
            : [sql`coordinator = ${input.coordinator}`]),
          ...(input.work === undefined ? [] : [sql`work = ${input.work}`]),
        ])} ORDER BY id`.pipe(Effect.orDie);

      return rows.map(toThread);
    });

    /**
     * Sends and withdraws that found the door away, each tried again when the
     * door they need is back, and on a schedule while they wait (a door that
     * stays connected while its Plannotator is down never says it is back):
     * every minute at first, then less often, to every ten. They're keyed by
     * action and item, so a postponed send never blocks a later postponed
     * withdraw of the same item, and each remembers the door it needs
     * (`any-door` for a send with no pinned primary). Kept in memory, so a
     * server restart drops them; what the restart's catch-up finds still
     * unsent or unwithdrawn is postponed again.
     */
    const waiting = new Map<string, Waiting>();

    /** How many times each retry running now has been tried, so one that fails again waits longer. */
    const trying = new Map<string, number>();

    const retryDelay = (tries: number) =>
      Math.min(
        Duration.toMillis("10 minutes"),
        Duration.toMillis("1 minute") * 2 ** tries,
      );

    const postpone = (
      action: "send" | "withdraw",
      id: HeldId,
      door: MachineId | "any-door",
    ) =>
      Effect.gen(function* () {
        const key = `${action}:${id}`;
        const tries = trying.get(key) ?? 0;
        const now = yield* Clock.currentTimeMillis;

        waiting.set(key, {
          held: id,
          door,
          tries: tries + 1,
          due: now + retryDelay(tries),
        });
      });

    /** The door a send needs: the pinned primary, else any connected one. */
    const sendDoor = Effect.gen(function* () {
      const rows = yield* sql<{
        readonly machine: string;
      }>`SELECT machine FROM inbox_primary WHERE id = 1`.pipe(Effect.orDie);

      const pinned = rows[0]?.machine;

      return pinned === undefined ? "any-door" : MachineId.make(pinned);
    });

    /**
     * Whether this is the last card of its thread to close: every other card
     * is no longer open on his side and has had its own withdrawal claimed
     * (one still to come is the last instead).
     */
    const closesThread = (item: Held, thread: string) =>
      Effect.gen(function* () {
        const others = yield* sql<{
          readonly held: string;
          readonly withdrawn: number;
        }>`SELECT held, withdrawn FROM inbox_sent
          WHERE thread = ${thread} AND held IS NOT NULL AND held != ${item.id}`.pipe(
          Effect.orDie,
        );

        for (const other of others)
          if (other.withdrawn === 0 || (yield* isOpen(other.held)))
            return false;

        return true;
      });

    /** The thread's permission cards, or nothing while one of them is still open. */
    const settledCards = (thread: string) =>
      Effect.gen(function* () {
        const rows = yield* sql<{
          readonly message: string;
          readonly held: string;
          readonly withdrawn: number;
        }>`SELECT message, held, withdrawn FROM inbox_sent
          WHERE thread = ${thread} AND card IS NOT NULL`.pipe(Effect.orDie);

        for (const row of rows)
          if (row.withdrawn === 0 || (yield* isOpen(row.held)))
            return undefined;

        return [
          ...new Set(rows.map((row) => InboxMessageId.make(row.message))),
        ];
      });

    /** Withdraws the item's Inbox question, once. With no permission card left open in its thread, a permission's also archives a thread that was only its own, and has one of other work marked read. */
    const withdrawQuestion = (item: Held, reason: string) => {
      const run = Effect.gen(function* () {
        if (item.sent === undefined) return;

        const message = item.sent.message;
        const thread = item.sent.thread;

        // The card stays while another open item shares it
        if ((yield* sharing(message)).some((other) => other.id !== item.id))
          return;

        const claimed = yield* sql<{
          readonly thread: string;
        }>`UPDATE inbox_sent SET withdrawn = 1
          WHERE message = ${message} AND withdrawn = 0 RETURNING thread`.pipe(
          Effect.orDie,
        );

        if (claimed.length === 0) return;

        // `withdrawn` stays 1 only once the withdraw landed: a refusal, a
        // defect or an interruption (a door dropping under the call) puts
        // it back to 0 and tries again when the door is back. Repeating the
        // withdraw is safe, as it goes out under one key per message.
        const undo = Effect.gen(function* () {
          yield* sql`UPDATE inbox_sent SET withdrawn = 0 WHERE message = ${message}`.pipe(
            Effect.orDie,
          );

          const row = yield* threadRow(thread);

          yield* postpone(
            "withdraw",
            item.id,
            row === undefined ? "any-door" : MachineId.make(row.door),
          );
        });

        const own =
          item.kind === "permission" &&
          (yield* threadRow(thread))?.permission_only === 1;

        const archive = own && (yield* closesThread(item, thread));

        const read =
          item.kind === "permission" && !own
            ? yield* settledCards(thread)
            : undefined;

        yield* withdraw({
          thread,
          message,
          reason,
          ...(archive && { archive }),
          ...(read !== undefined && { read }),
        }).pipe(
          Effect.catchTag("ThreadNotFound", () => Effect.void),
          Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : undo)),
          Effect.catchTag("InboxUnreachable", () => Effect.void),
        );
      });

      // Taking turns with the sends and with each other, so a permission
      // that is joining the thread is seen, and the one that closes the last
      // card can tell it is
      return item.kind === "permission" ? sending.withPermit(run) : run;
    };

    const react = (item: Held): Effect.Effect<void> => {
      if (item.state === "open")
        return (item.urgent ||
          item.kind === "permission" ||
          item.about.thread !== undefined) &&
          // A coordinator has it first
          item.withCoordinator === undefined &&
          // A pull request's permission only ever gets its link
          item.permission?.pull !== true &&
          item.sent === undefined
          ? sendHeld({ held: item.id }).pipe(
              Effect.asVoid,
              Effect.catchTags({
                InboxUnreachable: () =>
                  sendDoor.pipe(
                    Effect.flatMap((door) => postpone("send", item.id, door)),
                  ),
                HeldNotFound: () => Effect.void,
              }),
            )
          : Effect.void;

      if (item.state === "answered") {
        const from = item.answer?.from ?? "Decisions";

        const label =
          item.kind === "permission" ? answerLabel(item) : undefined;

        // A permission's card gets a closing line either way, naming what it
        // was answered with. Another kind answered in the Inbox needs none:
        // the Inbox shows it as answered already
        if (item.answer?.from === "inbox")
          return item.kind === "permission"
            ? withdrawQuestion(item, `Done: ${label ?? "answered"}`)
            : Effect.void;

        const recorded = recordedLine(item.answer);

        if (recorded !== undefined)
          return withdrawQuestion(
            item,
            label === undefined ? recorded : `${recorded}: ${label}`,
          );

        return withdrawQuestion(
          item,
          label === undefined
            ? `Answered in ${from}`
            : `Answered in ${from}: ${label}`,
        );
      }

      return withdrawQuestion(item, pulledBackLine(item) ?? "No longer needed");
    };

    const safely = (item: Held) =>
      react(item).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("An Inbox reaction to a held item failed", cause),
        ),
      );

    /** Tries a postponed send or withdraw again, taking it off the list first; one that fails again is postponed a little longer. */
    const retry = ([key, entry]: readonly [string, Waiting]) =>
      Effect.gen(function* () {
        waiting.delete(key);
        trying.set(key, entry.tries);

        const item = yield* held.get({ held: entry.held }).pipe(Effect.option);

        if (Option.isSome(item)) yield* safely(item.value);
      }).pipe(Effect.ensuring(Effect.sync(() => trying.delete(key))));

    yield* held.changes().pipe(Stream.runForEach(safely), Effect.forkScoped);

    yield* channel.changes.pipe(
      Stream.filter((change) => change.connected),
      Stream.runForEach((change) =>
        Effect.gen(function* () {
          const isDoor = (yield* readDoors).some(
            (door) => door.machine === change.machine && door.reachable,
          );

          yield* Effect.forEach(
            [...waiting].filter(
              ([, entry]) =>
                entry.door === change.machine ||
                (entry.door === "any-door" && isDoor),
            ),
            retry,
            { discard: true },
          );
        }),
      ),
      Effect.forkScoped,
    );

    // A door that stays connected while its Plannotator is down says nothing
    // when the Plannotator is back, so what waits is tried when it is due,
    // while its door is connected
    yield* Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const connected = (yield* readDoors).filter((door) => door.reachable);

      yield* Effect.forEach(
        [...waiting].filter(
          ([, entry]) =>
            entry.due <= now &&
            connected.some(
              (door) =>
                entry.door === "any-door" || entry.door === door.machine,
            ),
        ),
        retry,
        { discard: true },
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("An Inbox retry failed", cause),
      ),
      Effect.repeat(Schedule.spaced("10 seconds")),
      Effect.forkScoped,
    );

    yield* Effect.yieldNow;

    yield* held
      .list({
        states: ["open", "answered", "superseded", "withdrawn"],
        area: "all",
      })
      .pipe(
        Effect.flatMap((existing) =>
          Effect.forEach(existing, safely, { discard: true }),
        ),
        Effect.forkScoped,
      );

    return Context.make(
      Service,
      Service.of({
        doors,
        setPrimary,
        send,
        sendHeld,
        withdraw,
        ingest,
        markHandled,
        threads,
        report: waitingLists.report,
        waiting: waitingLists.waiting,
      }),
    ).pipe(Context.add(Finished, waitingLists.finished));
  }),
);
