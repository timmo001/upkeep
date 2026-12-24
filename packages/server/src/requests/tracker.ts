/**
 * The statuses of the open requests, worked out from the sessions, work and
 * held items (`status.ts`) and kept only here. One pass at a time, so a
 * coordinator's transcript is never read twice at once however many pages ask,
 * and none run while nothing is open.
 */
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { CoordinatorId, RequestId, WorkId } from "@upkeep/api/ids";
import { Service as Machines } from "@upkeep/api/machines/Service";
import type { Message, MessageStatus } from "@upkeep/api/requests/Schema";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import type { Session } from "@upkeep/api/sessions/Schema";
import { Service as Work } from "@upkeep/api/work/Service";
import {
  DateTime,
  Duration,
  Effect,
  Fiber,
  Option,
  Queue,
  Schedule,
  Semaphore,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { backgroundFor } from "../sessions/stuck.ts";
import { orDieSql } from "../store/Store.ts";
import {
  type Asked,
  envelopeRequestIds,
  type Kept,
  readyFor,
  statusOf,
  type Turn,
  turnSnapshot,
  words,
  workStatus,
} from "./status.ts";
import { userThread } from "./thread.ts";

interface Row {
  readonly id: string;
  readonly thread: string;
  readonly author: string;
  readonly at: string;
  readonly work: string | null;
  readonly reply_to: string | null;
  readonly interim: number;
  readonly coordinator: string | null;
}

/** An unanswered request older than this says nothing more. */
const staleAfter = readyFor;

/** How long a new status of the same kind waits, so words don't flicker. */
const dwell = 1500;

/** The shortest time between two reads of a transcript. */
const readGap = 1500;

/** How long a pass waits for a read before going on with the last status. */
const readWait = "1 second";

/** A read slower than this is given up on. */
const readPatience = "20 seconds";

/** What a coordinator's turns have been seen to be given. */
interface Watched {
  session: string | undefined;
  inTurn: Set<RequestId>;
  seen: Set<RequestId>;
  turn: Turn | undefined;
  readAt: number;
  /** The read under way. */
  reading: Fiber.Fiber<void> | undefined;
}

interface Published {
  readonly status: MessageStatus | undefined;
  readonly at: number;
}

const same = (a: MessageStatus | undefined, b: MessageStatus | undefined) =>
  a?.kind === b?.kind && a?.text === b?.text;

const millis = (at: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(at));

export const followStatuses = Effect.fnUntraced(function* (options: {
  /** Requests still being handed over, which the page doesn't have yet. */
  readonly sending: ReadonlySet<RequestId>;
  /** Sends a message again, with the status it has now. */
  readonly publish: (
    thread: string,
    request: RequestId,
    status: MessageStatus | undefined,
  ) => Effect.Effect<void>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* Sessions;
  const work = yield* Work;
  const held = yield* Held;
  const coordinators = yield* Coordinators;
  const machines = yield* Machines;
  const scope = yield* Effect.scope;

  const kept = new Map<RequestId, Kept>();
  const published = new Map<RequestId, Published>();
  const watched = new Map<CoordinatorId, Watched>();
  const passing = Semaphore.makeUnsafe(1);
  const poked = yield* Queue.sliding<void>(1);

  /** When the last pass began, so a message newer than it asks for another. */
  let passed = -1;

  /** How soon to look again, or nothing when there's nothing to watch. */
  let next: "2 seconds" | "60 seconds" | undefined;

  const poke = Queue.offer(poked, undefined).pipe(Effect.asVoid);

  const watchOf = (coordinator: CoordinatorId) => {
    const found = watched.get(coordinator) ?? {
      session: undefined,
      inTurn: new Set<RequestId>(),
      seen: new Set<RequestId>(),
      turn: undefined,
      readAt: 0,
      reading: undefined,
    };

    watched.set(coordinator, found);

    return found;
  };

  /** Reads the transcript into `watch`; a read that fails leaves it as it was. */
  const fetch = Effect.fnUntraced(function* (watch: Watched, session: Session) {
    const page = (limit: number, before?: string) =>
      sessions.transcript({
        session: session.id,
        limit,
        ...(before !== undefined && { before }),
      });

    // The first read reaches back for requests given before this server began
    const first = yield* page(watch.seen.size === 0 ? 40 : 15);
    let messages = first.messages;

    if (
      first.next !== undefined &&
      watch.inTurn.size === 0 &&
      messages.every((message) => message.role !== "user")
    )
      messages = [...messages, ...(yield* page(30, first.next)).messages];

    // Another session by now
    if (watch.session !== session.id) return;

    const turn = turnSnapshot(messages);

    watch.inTurn = new Set(
      turn.complete ? turn.ids : [...watch.inTurn, ...turn.ids],
    );

    for (const id of [...turn.ids, ...turn.earlier]) watch.seen.add(id);
    watch.turn = turn;
    watch.readAt = DateTime.toEpochMillis(yield* DateTime.now);
  });

  /**
   * The turn the session is on, or nothing when it hasn't come in time. One
   * read at a time: a slow one carries on, and asks for another pass.
   */
  const read = Effect.fnUntraced(function* (
    watch: Watched,
    session: Session,
    now: number,
  ) {
    if (watch.turn !== undefined && now - watch.readAt < readGap)
      return watch.turn;

    let late = false;

    watch.reading ??= yield* fetch(watch, session).pipe(
      Effect.timeout(readPatience),
      Effect.catchCause((cause) =>
        Effect.logDebug("A transcript wasn't read", cause),
      ),
      Effect.andThen(
        Effect.suspend(() => {
          watch.reading = undefined;

          return late ? poke : Effect.void;
        }),
      ),
      Effect.forkIn(scope),
    );

    const done = yield* Fiber.join(watch.reading).pipe(
      Effect.timeoutOption(readWait),
    );

    late = Option.isNone(done);

    return watch.turn !== undefined && watch.readAt >= now
      ? watch.turn
      : undefined;
  });

  /** When the coordinator last began to wait on another, or on a subagent. */
  const awaitingSince = Effect.fnUntraced(function* (
    coordinator: CoordinatorId,
    session: Session,
  ) {
    const asks = (yield* coordinators
      .messages({ coordinator })
      .pipe(Effect.orElseSucceed(() => [])))
      .filter(
        (message) =>
          message.kind === "ask" &&
          message.from === coordinator &&
          message.state === "open",
      )
      .map((message) => DateTime.toEpochMillis(message.at));

    const children = (yield* sessions.list({
      states: ["starting", "running", "waiting"],
    }))
      .filter((each) => each.owner.parent === session.id)
      .map((each) => DateTime.toEpochMillis(each.startedAt));

    const all = [...asks, ...children];

    return all.length === 0 ? undefined : Math.max(...all);
  });

  /** What each of a coordinator's open requests is shown as. */
  const look = Effect.fnUntraced(function* (
    coordinator: CoordinatorId,
    asked: ReadonlyArray<Asked>,
    stored: ReadonlySet<RequestId>,
    now: number,
  ) {
    const id = yield* coordinators.get({ coordinator }).pipe(
      Effect.map((found) => found.session),
      Effect.orElseSucceed(() => undefined),
    );

    const session =
      id === undefined
        ? undefined
        : yield* sessions
            .get({ session: id })
            .pipe(Effect.orElseSucceed(() => undefined));

    const machine =
      session === undefined
        ? undefined
        : yield* machines
            .get({ machine: session.machine })
            .pipe(Effect.orElseSucceed(() => undefined));

    const watch = watchOf(coordinator);

    if (watch.session !== session?.id) {
      watch.session = session?.id;
      watch.turn = undefined;
      watch.inTurn = new Set();
      // What the one before was given says nothing of this one
      watch.seen = new Set();
      watch.reading = undefined;
    }

    const busy =
      session?.state === "running" ||
      session?.state === "waiting" ||
      session?.state === "compacting";

    // A failed turn keeps its requests, to say which ones it failed
    if (!busy && session?.stopped === undefined) watch.inTurn = new Set();

    const away = machine?.connected === false;

    const at = DateTime.toEpochMillis;
    const taking = session?.state === "running" || session?.state === "waiting";

    // Once more as it goes idle, for what it left running in the background
    const left =
      session?.state === "idle" &&
      watch.readAt < at(session.stateSince ?? session.startedAt);

    const latest =
      session !== undefined && !away && (taking || left)
        ? yield* read(watch, session, now)
        : undefined;

    const turn = taking ? latest : undefined;
    const started = watch.turn?.background;

    const background =
      started !== undefined && now - started < Duration.toMillis(backgroundFor)
        ? started
        : undefined;

    // Only asked for when the turn itself doesn't show an answer is coming
    const quiet =
      asked.some((each) => !watch.inTurn.has(each.id)) ||
      (turn !== undefined && now - turn.activity >= 60_000);

    const others =
      session !== undefined && quiet
        ? yield* awaitingSince(coordinator, session)
        : undefined;

    const awaited =
      others === undefined && background === undefined
        ? undefined
        : Math.max(others ?? 0, background ?? 0);

    for (const each of asked)
      kept.set(
        each.id,
        statusOf(
          each,
          {
            now,
            session:
              session === undefined
                ? undefined
                : {
                    state: session.state,
                    startedAt: at(session.startedAt),
                    since: DateTime.toEpochMillis(
                      session.stateSince ?? session.startedAt,
                    ),
                    stoppedAt:
                      session.stopped === undefined
                        ? undefined
                        : DateTime.toEpochMillis(session.stopped.at),
                  },
            awaySince:
              away && machine !== undefined
                ? DateTime.toEpochMillis(machine.lastSeen)
                : undefined,
            stored,
            turn,
            inTurn: watch.inTurn,
            seen: watch.seen,
            awaitingSince: awaited,
          },
          kept.get(each.id),
        ),
      );
  });

  const pass = Effect.gen(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);

    const cutoff = DateTime.formatIso(
      DateTime.makeUnsafe(Math.max(0, now - staleAfter)),
    );

    const rows =
      yield* sql<Row>`SELECT id, thread, author, at, work, reply_to, interim, coordinator
      FROM requests WHERE cleared = 0 AND (at >= ${cutoff}
        OR id IN (SELECT reply_to FROM requests WHERE cleared = 0 AND work IS NOT NULL)
        OR reply_to IN (SELECT reply_to FROM requests WHERE cleared = 0 AND work IS NOT NULL))
      ORDER BY id`.pipe(orDieSql);

    const replies = Map.groupBy(
      rows.filter((row) => row.reply_to !== null),
      (row) => row.reply_to,
    );

    const people = rows.filter(
      (row) =>
        row.author === "person" && !options.sending.has(RequestId.make(row.id)),
    );

    /** The newest answered request on each thread. */
    const answered = new Map<string, string>();

    for (const row of people)
      if (replies.get(row.id)?.some((reply) => reply.interim === 0) === true)
        answered.set(row.thread, row.id);

    const statuses = new Map<string, MessageStatus | undefined>();
    const open = new Map<CoordinatorId, Array<Asked>>();
    const worked: Array<readonly [Row, WorkId]> = [];

    for (const row of people) {
      const given = replies.get(row.id) ?? [];
      const linked = given.findLast((reply) => reply.work !== null)?.work;

      statuses.set(row.id, undefined);

      if (linked !== undefined && linked !== null) {
        worked.push([row, WorkId.make(linked)]);
        continue;
      }

      if (given.some((reply) => reply.interim === 0) || row.at < cutoff)
        continue;

      const coordinator = CoordinatorId.make(row.coordinator ?? "general");
      const asked = open.get(coordinator) ?? [];
      const interim = given.findLast((reply) => reply.interim === 1);

      asked.push({
        id: RequestId.make(row.id),
        owner: row.thread === userThread,
        at: millis(row.at),
        interimAt: interim === undefined ? undefined : millis(interim.at),
        passedOver: (answered.get(row.thread) ?? "") > row.id,
      });
      open.set(coordinator, asked);
    }

    if (open.size > 0) {
      const waiting = yield* sql<{
        readonly message: string;
      }>`SELECT message FROM session_wakes`.pipe(orDieSql);

      const stored = new Set(
        waiting.flatMap((each) => envelopeRequestIds(each.message)),
      );

      for (const [coordinator, asked] of open) {
        yield* look(coordinator, asked, stored, now);

        for (const each of asked)
          statuses.set(each.id, kept.get(each.id)?.status);
      }
    }

    let following = false;

    if (worked.length > 0) {
      const linked = yield* Effect.forEach(worked, ([row, id]) =>
        work.get({ work: id }).pipe(
          Effect.option,
          Effect.map((found) => Option.map(found, (item) => ({ row, item }))),
        ),
      );

      const found = linked.flatMap(Option.toArray);

      // Answered ones only matter for what is done, and there are many
      const items = yield* held.list({
        area: "all",
        states: found.some(({ item }) => item.state === "done")
          ? ["open", "answered"]
          : ["open"],
        kinds: ["decision", "asks-you", "permission", "review", "failure"],
      });

      for (const { row, item } of found) {
        const status = workStatus(
          item,
          items.filter((each) => each.about.work === item.id),
          row.thread === userThread,
          now,
        );

        statuses.set(row.id, status);
        following ||= status !== undefined || item.state !== "done";
      }
    }

    /** Whether a new status waits out `dwell`, so another pass has to send it. */
    let dwelling = false;

    for (const row of people) {
      const id = RequestId.make(row.id);
      const status = statuses.get(row.id);
      const before = published.get(id);

      if (same(before?.status, status)) continue;

      if (
        before?.status?.kind === "working" &&
        status?.kind === "working" &&
        now - before.at < dwell
      ) {
        dwelling = true;
        continue;
      }

      published.set(id, { status, at: now });
      yield* options.publish(row.thread, id, status);
    }

    // Cleared, or gone: nothing more is said of them
    for (const id of published.keys())
      if (!statuses.has(id)) published.delete(id);

    for (const id of kept.keys()) if (!statuses.has(id)) kept.delete(id);

    const unanswered = [...open.values()].flat();

    // One given up on can still recover, but there is no hurry
    const live = unanswered.some((each) => {
      const status = kept.get(each.id)?.status;

      return status !== undefined && status !== words.wrong;
    });

    const failed = unanswered.some(
      (each) => kept.get(each.id)?.status === words.wrong,
    );

    next =
      options.sending.size > 0 || live || dwelling
        ? "2 seconds"
        : failed || following
          ? "60 seconds"
          : undefined;

    passed = now;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Couldn't work out the requests' statuses", cause),
    ),
    passing.withPermits(1),
  );

  /** A pass of its own, so a caller that hangs up can't cut one short. */
  const refresh = pass.pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join));

  yield* Effect.gen(function* () {
    yield* pass;

    // Several changes at once make one more pass
    yield* Effect.sleep("250 millis");

    yield* next === undefined
      ? Queue.take(poked)
      : Effect.raceFirst(Effect.sleep(next), Queue.take(poked));
  }).pipe(Effect.repeat(Schedule.forever), Effect.forkIn(scope));

  // Followed work can take days and sessions change all the time, so what
  // sessions and coordinators do counts only while a message is unanswered
  yield* Stream.mergeAll(
    [
      Stream.merge(
        sessions.changes().pipe(Stream.as(undefined)),
        coordinators.changes().pipe(Stream.as(undefined)),
      ).pipe(Stream.filter(() => next === "2 seconds")),
      Stream.merge(
        work.changes().pipe(Stream.as(undefined)),
        held.changes().pipe(Stream.as(undefined)),
      ).pipe(Stream.filter(() => next !== undefined)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Stream.runForEach(() => poke),
    Effect.forkIn(scope),
  );

  return {
    poke,
    /** Looks now, rather than waiting for the next tick. */
    refresh,
    /** The messages with their statuses as they are now. */
    attach: Effect.fnUntraced(function* (messages: ReadonlyArray<Message>) {
      if (
        messages.some(
          (message) =>
            message.from === "person" &&
            DateTime.toEpochMillis(message.at) >= passed,
        ) ||
        passed < 0
      )
        yield* refresh;

      return messages.map((message): Message => {
        const status = published.get(message.id)?.status;

        return status === undefined
          ? message
          : Object.assign({}, message, { status });
      });
    }),
  };
});
