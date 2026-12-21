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
 * - Held's changes are reacted to: an urgent item, and any permission that
 *   blocks a session, is sent by itself (a permission into its coordinator's
 *   one thread of permissions), and a sent item that was answered elsewhere,
 *   superseded or withdrawn has its Inbox question withdrawn once, and the
 *   last permission closed in a coordinator's thread of permissions asks the
 *   door to archive that thread with it. Both are
 *   caught up on start, and a send or withdraw that found the door away or
 *   its Plannotator down is tried again when the door is back and, while it
 *   waits, every minute at first and then less often, to every ten.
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
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { AnswerHeld, Held } from "@upkeep/api/held/Schema";
import { pulledBackLine, recordedLine } from "@upkeep/api/held/Schema";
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
} from "effect";
import type { RpcClientError } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { Channel, type WorkerClient } from "../machines/Channel.ts";
import { answerLabel, isStanding, scopeOfLabel } from "../held/permission.ts";
import { newId } from "../store/ids.ts";
import { choiceOfVerdict, splitAnswer } from "./answer.ts";
import { plan, type RouteState, type SentRef, Target } from "./route.ts";

interface ThreadRow {
  readonly id: string;
  readonly subject: string;
  readonly coordinator: string | null;
  readonly work: string | null;
  readonly session: string | null;
  readonly door: string;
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

const clip = (text: string, length: number) =>
  text.length > length ? text.slice(0, length) : text;

/** The reply's text, with any question answers listed under it. */
const wakeMessage = (reply: IncomingReply, notes: ReadonlyArray<string>) => {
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

  return body === "" ? "(an empty reply)" : body;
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

/** Where an answer was given, as a person would say it. */
const sourceWords = (from: string) =>
  Match.value(from).pipe(
    Match.when("dashboard", () => "the dashboard"),
    Match.when("inbox", () => "the Inbox"),
    Match.when("session", () => "a session"),
    Match.when("cli", () => "the command line"),
    Match.orElse((other) => other),
  );

export const layerSql = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const log = yield* Log.Service;
    const machines = yield* Machines.Service;
    const channel = yield* Channel;
    const coordinators = yield* Coordinators.Service;
    const work = yield* Work.Service;
    const sessions = yield* Sessions.Service;
    const held = yield* HeldService.Service;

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

    const send = Effect.fn("Inbox.send")(function* (input: Send) {
      const existing =
        "thread" in input ? yield* threadRow(input.thread) : undefined;

      if ("thread" in input && existing === undefined)
        return yield* new ThreadNotFound({ thread: input.thread });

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

      const key = yield* newId("ibx");

      const payload: KeyedInboxSend = { key, send: input };

      const sent = yield* callDoor(primary.machine, (client) =>
        client["worker.inboxSend"](payload),
      );

      const at = DateTime.formatIso(yield* DateTime.now);

      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            // A new thread, or a send that landed in another one than it
            // asked for (a repeat asked again after its card was answered)
            if ("subject" in input || sent.thread !== input.thread)
              yield* sql`INSERT OR IGNORE INTO inbox_threads (id, subject, coordinator, work, session, door)
                VALUES (${sent.thread}, ${"subject" in input ? input.subject : (existing?.subject ?? input.thread)}, ${input.coordinator ?? null},
                  ${input.work ?? null}, ${input.session ?? null}, ${primary.machine})`;

            yield* sql`INSERT OR IGNORE INTO inbox_sent (key, thread, message, held, session, coordinator, withdrawn, at)
              VALUES (${key}, ${sent.thread}, ${sent.message}, ${input.held ?? null},
                ${input.session ?? null}, ${input.coordinator ?? null}, 0, ${at})`;
          }),
        )
        .pipe(Effect.orDie);

      yield* log.append(
        logEntry(
          `Sent to the Inbox: ${"subject" in input ? input.subject : (existing?.subject ?? input.thread)}`,
          {
            coordinator: input.coordinator,
            work: input.work,
            session: input.session,
          },
        ),
      );

      return { thread: sent.thread, message: sent.message } satisfies Sent;
    });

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

    /** The newest of a coordinator's permissions threads that has a held item still open in it. */
    const openPermissionThread = (
      subject: string,
      coordinator: CoordinatorId,
    ) =>
      Effect.gen(function* () {
        const candidates = yield* sql<{
          readonly id: string;
        }>`SELECT id FROM inbox_threads WHERE subject = ${subject}
          AND coordinator = ${coordinator} ORDER BY id DESC`.pipe(Effect.orDie);

        for (const { id } of candidates) {
          const cards = yield* sql<{
            readonly held: string;
          }>`SELECT held FROM inbox_sent
            WHERE thread = ${id} AND held IS NOT NULL`.pipe(Effect.orDie);

          for (const { held: card } of cards)
            if (yield* isOpen(card)) return id;
        }

        return undefined;
      });

    const sendHeld = Effect.fn("Inbox.sendHeld")(function* (input: SendHeld) {
      return yield* sending.withPermit(
        Effect.gen(function* () {
          const item = yield* held.get({ held: input.held });

          if (item.sent !== undefined) return item.sent satisfies Sent;

          const payload = yield* held.inboxPayload({ held: input.held });

          const permission = item.kind === "permission";

          const links: Mutable<
            Pick<Send, "body" | "held" | "coordinator" | "work" | "session">
          > = {
            body: payload.body,
            held: input.held,
            coordinator: item.coordinator,
          };

          // A permission goes in its coordinator's one thread of permissions,
          // linked to the coordinator alone: a reply there that answers none
          // of them is the coordinator's, not the first session's that asked
          if (!permission) {
            if (item.about.work !== undefined) links.work = item.about.work;

            if (item.about.session !== undefined)
              links.session = item.about.session;
          }

          const subject = permission
            ? `Permissions: ${item.coordinator}`
            : payload.subject;

          // ...and while one of its cards is still open on his side: once
          // every item in it is answered, superseded or withdrawn (whether or
          // not its card has been closed yet), the next permission starts a
          // new thread
          const existing = permission
            ? yield* openPermissionThread(subject, item.coordinator)
            : payload.thread;

          const sent = yield* (
            existing === undefined
              ? send({ subject, ...links })
              : send({ thread: InboxThreadId.make(existing), ...links }).pipe(
                  Effect.catchTag("ThreadNotFound", () =>
                    send({ subject, ...links }),
                  ),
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

    /** Hands an answer from the Inbox to Decisions, or says why it wasn't taken. `asked` is the message that asked it: its own entry of a reply that answers several. */
    const answerHeld = (
      id: HeldId,
      reply: IncomingReply,
      asked?: InboxMessageId,
    ): Effect.Effect<Taken> =>
      Effect.gen(function* () {
        const item = yield* held.get({ held: id });

        const entries = Object.entries(reply.answers);

        const isVerdict = ([key]: readonly [string, string]) =>
          key.endsWith(`/${verdictKey}`);

        const cards = entries.filter((entry) => !isVerdict(entry));

        // His verdict on a guided review that asked this item
        const verdict =
          asked === undefined
            ? undefined
            : entries.find(
                (entry) => isVerdict(entry) && entry[0].startsWith(`${asked}/`),
              )?.[1];

        const own =
          asked === undefined
            ? undefined
            : cards.find(([key]) => key.startsWith(`${asked}/`));

        // Words that answer no card are a comment, unless they name a choice
        const typed =
          verdict === undefined && own === undefined && cards.length !== 1;

        const value =
          own !== undefined
            ? own[1]
            : cards.length === 1
              ? (cards[0]?.[1] ?? "")
              : reply.text;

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
                : typed && item.choices.length > 0 && item.state === "open"
                  ? undefined
                  : { held: id, from: "inbox", text: value };

        // Not a failed answer: the card is still open, and the words go on
        // to whoever owns the thread
        if (request === undefined)
          return {
            note: `A comment on "${item.title}": its card is still open, so nothing was answered`,
          } satisfies Taken;

        const said = verdictChoice ?? pick;

        return yield* held.answer(request).pipe(
          Effect.as<Taken>({ taken: true }),
          Effect.catchTag("AlreadyAnswered", (error) =>
            Effect.gen(function* () {
              const chosen = answerLabel(yield* held.get({ held: id }));
              const source = sourceWords(error.answer.from);

              // Only a strictly wider choice than the one that stood is a
              // standing rule he wants: it goes to the coordinator to make,
              // not dropped. A narrower or equal one is just late.
              const standing =
                item.kind === "permission" &&
                isStanding(
                  scope !== undefined
                    ? { choice: "allow-for", scope }
                    : { choice: picked?.id },
                  error.answer,
                );

              const late = `Already answered in ${source}: ${chosen ?? "answered"}. Your answer "${said}" came after it, so it didn't change that.`;

              return {
                note: `Decisions already had an answer from ${error.answer.from}${
                  standing
                    ? ` (${chosen ?? "answered"}). The user then chose "${said}" on "${item.title}", a standing rule: make the wider config change and report done`
                    : ""
                }`,
                told: late,
                ...(standing && {
                  standing: {
                    coordinator: item.coordinator,
                    told: `${late} "${said}" is a standing rule, so it has been passed on to the ${item.coordinator} coordinator to set up.`,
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

    /** Tries the plan's targets in order; the first that takes the reply is where it went. What it has to tell him about an answer that came too late is added to `told`. */
    const deliver = (
      reply: IncomingReply,
      state: RouteState,
      told: Array<string>,
    ) =>
      Effect.gen(function* () {
        const notes: Array<string> = [];

        const messageOf = (id: HeldId) =>
          [state.answered, ...state.open].find((sent) => sent?.held === id)
            ?.message;

        // A reply can answer several held questions of the thread at once,
        // each entry keyed by the message that asked it
        const keyed = new Map<string, SentRef>();

        for (const sent of [state.answered, ...state.open])
          if (sent?.held !== undefined) keyed.set(sent.message, sent);

        // What each card did with its answer: asked once, here, whatever the
        // plan does after
        const results = new Map<HeldId, Taken>();

        const taken: Array<HeldId> = [];

        // A late answer that is a standing rule wakes the coordinator that
        // owns it, whatever else the reply did, and he is told it was passed
        // on only when that wake went through
        const woke = new Set<CoordinatorId>();

        const tell = (late: ReadonlyArray<Exclude<Taken, { taken: true }>>) =>
          Effect.gen(function* () {
            for (const coordinator of new Set(
              late.flatMap((result) =>
                result.standing === undefined
                  ? []
                  : [result.standing.coordinator],
              ),
            ))
              if (
                !woke.has(coordinator) &&
                (yield* toCoordinator(
                  coordinator,
                  wakeMessage(reply, notes),
                )) !== undefined
              )
                woke.add(coordinator);

            for (const result of late) {
              const line =
                result.standing !== undefined &&
                woke.has(result.standing.coordinator)
                  ? result.standing.told
                  : result.told;

              if (line !== undefined && !told.includes(line)) told.push(line);
            }
          });

        // What a card's answer did for each held item that shares it, noted
        // once, here
        const settle = (ids: Iterable<HeldId>, message: InboxMessageId) =>
          Effect.gen(function* () {
            for (const id of ids) {
              const result = yield* answerHeld(id, reply, message);

              results.set(id, result);

              if ("taken" in result) taken.push(id);
              else if (!notes.includes(result.note)) notes.push(result.note);
            }
          });

        for (const sent of keyed.values()) {
          if (
            sent.held === undefined ||
            !Object.keys(reply.answers).some((key) =>
              key.startsWith(`${sent.message}/`),
            )
          )
            continue;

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

        yield* tell(
          [...results.values()].flatMap((result) =>
            "taken" in result ? [] : [result],
          ),
        );

        const first = taken[0];

        if (first !== undefined) return Routed.cases.Held.make({ held: first });

        const toRouted = (coordinator: CoordinatorId | undefined) =>
          coordinator === undefined
            ? undefined
            : Routed.cases.Coordinator.make({ coordinator });

        const [woken] = woke;

        if (woken !== undefined)
          return Routed.cases.Coordinator.make({ coordinator: woken });

        const attempt = (target: Target): Effect.Effect<Routed | undefined> =>
          Target.match(target, {
            Held: ({ held: id }) => {
              const cached = results.get(id);

              if (cached !== undefined)
                return Effect.succeed(
                  "taken" in cached
                    ? Routed.cases.Held.make({ held: id })
                    : undefined,
                );

              const message = messageOf(id);

              return answerHeld(id, reply, message).pipe(
                Effect.flatMap((result): Effect.Effect<Routed | undefined> => {
                  if ("taken" in result)
                    return message === undefined
                      ? Effect.succeed(Routed.cases.Held.make({ held: id }))
                      : sharing(message).pipe(
                          Effect.flatMap((others) =>
                            settle(
                              others
                                .map((each) => each.id)
                                .filter(
                                  (other) =>
                                    other !== id && !results.has(other),
                                ),
                              message,
                            ),
                          ),
                          Effect.as(Routed.cases.Held.make({ held: id })),
                        );

                  if (!notes.includes(result.note)) notes.push(result.note);

                  return tell([result]).pipe(
                    Effect.map(() =>
                      result.standing !== undefined &&
                      woke.has(result.standing.coordinator)
                        ? Routed.cases.Coordinator.make({
                            coordinator: result.standing.coordinator,
                          })
                        : undefined,
                    ),
                  );
                }),
              );
            },
            Session: ({ session }) =>
              sessions
                .wake({
                  session,
                  reason: "reply",
                  message: wakeMessage(reply, notes),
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
                  toCoordinator(owner.coordinator, wakeMessage(reply, notes)),
                ),
                Effect.catchTag("WorkNotFound", () =>
                  Effect.succeed(undefined),
                ),
                Effect.map(toRouted),
              ),
            Coordinator: ({ coordinator }) =>
              toCoordinator(coordinator, wakeMessage(reply, notes)).pipe(
                Effect.map(toRouted),
              ),
            General: () =>
              toCoordinator(general, wakeMessage(reply, notes)).pipe(
                Effect.flatMap((coordinator) =>
                  coordinator === undefined
                    ? Effect.die(
                        new Error("The General coordinator can't take a reply"),
                      )
                    : Effect.succeed(
                        Routed.cases.Coordinator.make({ coordinator }),
                      ),
                ),
              ),
          });

        for (const target of plan(state)) {
          const routed = yield* attempt(target);

          if (routed !== undefined) return routed;
        }

        return yield* Effect.die(new Error("A reply's plan had no target"));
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

        // A thread Upkeep didn't send into is linked to the session that
        // posted in it, once, and never over a link Upkeep gave it
        if (reply.session !== undefined)
          yield* sql`UPDATE inbox_threads SET session = ${reply.session}
            WHERE id = ${reply.thread} AND session IS NULL
              AND coordinator IS NULL AND work IS NULL`.pipe(Effect.orDie);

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
            : (yield* sql<SentRow>`SELECT * FROM inbox_sent WHERE message = ${reply.inReplyTo}`.pipe(
                Effect.orDie,
              ))[0];

        const open: Array<SentRef> = [];

        for (const row of sent) {
          if (row.held === null) continue;

          const state = yield* held.get({ held: HeldId.make(row.held) }).pipe(
            Effect.map((item) => item.state),
            Effect.catchTag("HeldNotFound", () => Effect.succeed("gone")),
          );

          if (state === "open") open.push(toSentRef(row));
        }

        const state: RouteState = {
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
          answered: answered === undefined ? undefined : toSentRef(answered),
          open,
        };

        const told: Array<string> = [];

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

      // What happened to an answer that came too late is told in the thread,
      // once the reply is safely delivered: a door that's away loses the line
      // but never the reply
      if (outcome.told.length > 0)
        yield* send({
          thread: InboxThreadId.make(reply.thread),
          body: outcome.told.join("\n\n"),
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

    /** Withdraws the item's Inbox question, once; a permission's also archives its thread when it was the last card open in it. */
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

        const archive =
          item.kind === "permission" && (yield* closesThread(item, thread));

        yield* withdraw({
          thread,
          message,
          reason,
          ...(archive && { archive }),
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
        return (item.urgent || item.kind === "permission") &&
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

    return Service.of({
      doors,
      setPrimary,
      send,
      sendHeld,
      withdraw,
      ingest,
      markHandled,
      threads,
    });
  }),
);
