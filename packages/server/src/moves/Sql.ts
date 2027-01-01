/**
 * The Moves service over the store: `layerSql`, the one implementation. It
 * owns the `session_moves` table and an in-process `PubSub` of every move as
 * it changes. A move goes on in the background once `start` has answered:
 * the old machine stops the running turns, packs the session, its workers
 * and their subagents with their folders' changes, and uploads the pack; the
 * server keeps it as a file (`Packs.ts`, never in the store) until the move
 * is over; the new machine downloads it, lands it and gives each session its
 * handoff; the sessions Upkeep knows are re-pointed at it; and the originals
 * are archived, children first, once the copy has landed. A new machine
 * that's away leaves the move `waiting`, and so does a link to it that drops
 * while it lands, since a copy may be there already: the pack is kept and
 * the landing, which a repeat finds its work in, is asked again when the
 * machine connects. Only the new machine refusing ends a move `failed`. A
 * move picks up where it stopped when a machine connects or the server
 * starts. Everything the move does to a machine goes through the worker
 * channel; nothing here touches OpenCode or git.
 *
 * `start` asks the old machine first (`worker.checkMove`) and refuses what it
 * can't carry before anything is stopped, so a refused move never interrupts
 * the agent.
 *
 * Each move takes turns with itself (one permit per id), and every step
 * re-reads the row, so a connect event and a start can both call `drive`
 * and the second finds the first's work done.
 */
import type { WorkerClient } from "../machines/Channel.ts";
import { Channel } from "../machines/Channel.ts";
import {
  type MachineId,
  MachineId as MachineIdSchema,
  SessionId,
} from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import * as Log from "@upkeep/api/log/Service";
import * as Machines from "@upkeep/api/machines/Service";
import {
  awayFrom,
  handOverEvery,
  handOverWait,
  leftAt,
} from "@upkeep/api/moves/handover";
import {
  type Move,
  MoveId as MoveIdSchema,
  MoveRefused,
  type MoveRef,
  type Moves,
  type MoveStart,
  MoveState,
  MoveStepFailed,
  moveEnded,
} from "@upkeep/api/moves/Schema";
import { Service } from "@upkeep/api/moves/Service";
import { waitsForRoom, type Session } from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import {
  Clock,
  DateTime,
  Effect,
  Layer,
  Option,
  Predicate,
  PubSub,
  Result,
  Schedule,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import type { RpcClientError } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { Relocation } from "../sessions/Relocation.ts";
import { newId } from "../store/ids.ts";
import { Packs } from "./Packs.ts";
import {
  cancelRefusal,
  capitalise,
  fenceWait,
  leftBehindNote,
  refusedWait,
  shownFor,
  startRefusal,
  visible,
  workersOf,
} from "./plan.ts";
import { Snapshots } from "./Snapshots.ts";

interface Row {
  readonly id: string;
  readonly session: string;
  readonly title: string;
  readonly from_machine: string;
  readonly to_machine: string;
  readonly state: string;
  readonly sessions: string;
  readonly members: string;
  readonly message: string | null;
  readonly progress: string;
  readonly created_at: number;
  readonly updated_at: number;
}

const Ids = Schema.Array(SessionId);

/** What a move has done so far, so a repeated step skips it. */
const Progress = Schema.Struct({
  /** The old machine has packed and uploaded: the pack is on the server. */
  packed: Schema.Boolean,
  /** What the pack left behind, as the old machine named it. */
  left: Schema.Array(Schema.String),
  /** The new machine was asked to land, so a copy may be there already and the move can't be taken back. */
  landing: Schema.Boolean,
  /** Where each session landed, once the new machine has them. */
  landed: Schema.NullOr(
    Schema.Array(Schema.Struct({ id: SessionId, directory: Schema.String })),
  ),
  /** The sessions Upkeep knows are pointed at the new machine. */
  relinked: Schema.Boolean,
  /** The originals archived on the old machine, children first. */
  archived: Ids,
  /**
   * Set on a move made from the session's copy, its old machine away:
   * whether it was working, and `dropped` once this server has given the move
   * up, unlike one a person cancelled.
   */
  handover: Schema.optionalKey(
    Schema.Struct({ resume: Schema.Boolean, dropped: Schema.Boolean }),
  ),
});

type Progress = typeof Progress.Type;

const fresh: Progress = {
  packed: false,
  left: [],
  landing: false,
  landed: null,
  relinked: false,
  archived: [],
};

const idsJson = Schema.fromJsonString(Ids);
const progressJson = Schema.fromJsonString(Progress);

const decodeIds = Schema.decodeUnknownSync(idsJson);
const encodeIds = Schema.encodeSync(idsJson);
const decodeProgress = Schema.decodeUnknownSync(progressJson);
const encodeProgress = Schema.encodeSync(progressJson);
const decodeState = Schema.decodeUnknownSync(MoveState);
const decodeMoveId = Schema.decodeUnknownSync(MoveIdSchema);
const decodeMachine = Schema.decodeUnknownSync(MachineIdSchema);
const decodeSession = Schema.decodeUnknownSync(SessionId);

/** Only what a move is told of its progress, so a row kept with less of it still lists. */
const decodeHandover = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      handover: Schema.optionalKey(Schema.Struct({ dropped: Schema.Boolean })),
    }),
  ),
);

const toMove = (row: Row): Move => ({
  id: decodeMoveId(row.id),
  session: decodeSession(row.session),
  title: row.title,
  from: decodeMachine(row.from_machine),
  to: decodeMachine(row.to_machine),
  state: decodeState(row.state),
  sessions: decodeIds(row.sessions),
  message: row.message,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  ...(decodeHandover(row.progress).handover?.dropped === true && {
    dropped: true,
  }),
});

const isTransport = (error: { readonly _tag: string }) =>
  Predicate.isTagged(error, "RpcClientError");

/**
 * A machine that couldn't be reached: no worker of it is connected, or the
 * link to it dropped. That says nothing of what it did, so it's not a refusal.
 */
class Unreachable extends Schema.TaggedError<Unreachable>()("Unreachable", {
  message: Schema.String,
}) {}

/** What a step changes on a move's row. Left out, a field stays. */
interface Patch {
  readonly state?: Move["state"];
  readonly title?: string;
  readonly sessions?: ReadonlyArray<SessionId>;
  readonly message?: string | null;
  readonly progress?: Progress;
}

export const layerSql = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const log = yield* Log.Service;
    const machines = yield* Machines.Service;
    const sessions = yield* Sessions.Service;
    const relocation = yield* Relocation;
    const packs = yield* Packs;
    const channel = yield* Channel;
    const scope = yield* Effect.scope;
    const infra = yield* Infra.Service;

    const pubsub = yield* Effect.acquireRelease(
      PubSub.unbounded<Move>(),
      PubSub.shutdown,
    );

    const snapshots = yield* Snapshots;
    const started = yield* Clock.currentTimeMillis;
    // One handover is made at a time, so no session gets two
    const handing = yield* Semaphore.make(1);

    const locks = new Map<string, Semaphore.Semaphore>();

    const lockOf = (id: string) => {
      const known = locks.get(id);

      if (known !== undefined) return known;

      const made = Semaphore.makeUnsafe(1);

      locks.set(id, made);

      return made;
    };

    const refused = (message: string) => new MoveRefused({ message });

    const rowOf = (id: string) =>
      sql<Row>`SELECT * FROM session_moves WHERE id = ${id}`.pipe(
        Effect.map((rows) => rows[0]),
        Effect.orDie,
      );

    const openRows = sql<Row>`SELECT * FROM session_moves
      WHERE state IN ('moving', 'waiting', 'landed')`.pipe(Effect.orDie);

    const note = (
      text: string,
      session: SessionId,
      level: "info" | "warn" = "info",
    ) => log.append({ kind: "session", text, notable: true, level, session });

    const logged =
      (what: string) =>
      <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logError(`Moves: ${what} failed`, cause),
          ),
        );

    const update = Effect.fnUntraced(function* (id: string, patch: Patch) {
      const row = yield* rowOf(id);

      if (row === undefined) return;

      const now = yield* Clock.currentTimeMillis;

      yield* sql`UPDATE session_moves SET
          state = ${patch.state ?? row.state},
          title = ${patch.title ?? row.title},
          sessions = ${patch.sessions === undefined ? row.sessions : encodeIds(patch.sessions)},
          message = ${patch.message === undefined ? row.message : patch.message},
          progress = ${patch.progress === undefined ? row.progress : encodeProgress(patch.progress)},
          updated_at = ${now}
        WHERE id = ${id}`.pipe(Effect.orDie);

      // A move that's over has no use for its pack, whichever way it ended
      if (patch.state !== undefined && moveEnded(patch.state))
        yield* packs.remove(id);

      const after = yield* rowOf(id);

      if (after !== undefined) yield* PubSub.publish(pubsub, toMove(after));
    });

    const connected = channel.connected;

    /** What a machine is called in a message: its name when it has one, else its id with the first letter capitalised. */
    const label = (machine: string) =>
      machines.get({ machine: decodeMachine(machine) }).pipe(
        Effect.map((found) => found.name ?? capitalise(machine)),
        Effect.orElseSucceed(() => capitalise(machine)),
      );

    const isConnected = (machine: string) =>
      Effect.map(connected, (all) => all.some((each) => each === machine));

    /**
     * A call on a machine's worker, retried over a dropped link. A machine
     * with no worker connected or a link that's dead is `Unreachable`, which
     * says nothing of what the call did; the worker's own failure is
     * `MoveStepFailed`, its refusal.
     */
    const onWorker = <A, E extends { readonly _tag: string }>(
      machine: MachineId,
      call: (
        client: WorkerClient,
      ) => Effect.Effect<A, E | RpcClientError.RpcClientError>,
    ): Effect.Effect<A, MoveStepFailed | Unreachable> =>
      Effect.gen(function* () {
        const client = yield* channel.worker(machine);

        if (Option.isNone(client))
          return yield* new Unreachable({
            message: `${yield* label(machine)} is offline`,
          });

        return yield* call(client.value);
      }).pipe(
        Effect.retry({
          schedule: Schedule.spaced("1 second"),
          times: 3,
          while: isTransport,
        }),
        Effect.catchTag("RpcClientError", () =>
          Effect.flatMap(label(machine), (name) =>
            Effect.fail(
              new Unreachable({ message: `The link to ${name} dropped` }),
            ),
          ),
        ),
        Effect.mapError((error) =>
          error instanceof MoveStepFailed || error instanceof Unreachable
            ? error
            : new MoveStepFailed({
                message:
                  Predicate.hasProperty(error, "message") &&
                  Predicate.isString(error.message)
                    ? error.message
                    : error._tag,
              }),
        ),
      );

    /** Gives a handover up, leaving its session where it is. */
    const drop = Effect.fnUntraced(function* (
      row: Row,
      progress: Progress,
      message: string,
    ) {
      yield* update(row.id, {
        state: "cancelled",
        message,
        progress: {
          ...progress,
          handover: { resume: false, dropped: true },
        },
      });
      yield* note(message, decodeSession(row.session));
      yield* relocation.settled(decodeIds(row.sessions));
    });

    const fail = Effect.fnUntraced(function* (row: Row, message: string) {
      yield* update(row.id, { state: "failed", message });
      yield* relocation.settled(decodeIds(row.sessions));
      yield* note(
        `Moving ${row.title} to ${yield* label(row.to_machine)} failed: ${message}`,
        decodeSession(row.session),
        "warn",
      );
    });

    /** Archives the originals the copy replaced, children first, when their machine is there. */
    const archive = Effect.fnUntraced(function* (row: Row) {
      const from = decodeMachine(row.from_machine);
      const progress = decodeProgress(row.progress);
      const done = new Set<SessionId>(progress.archived);
      const left = decodeIds(row.sessions).toReversed();

      for (const session of left) {
        if (done.has(session)) continue;

        const archived = yield* onWorker(from, (client) =>
          client["worker.stopSession"]({ session }).pipe(
            Effect.catchTag("NotRunningHere", () => Effect.void),
          ),
        ).pipe(Effect.option);

        if (Option.isNone(archived)) return false;

        done.add(session);

        yield* update(row.id, {
          progress: { ...progress, archived: [...done] },
        });
      }

      return true;
    });

    const step = Effect.fnUntraced(function* (id: string) {
      const row = yield* rowOf(id);

      if (row === undefined || moveEnded(decodeState(row.state))) return;

      const from = decodeMachine(row.from_machine);
      const to = decodeMachine(row.to_machine);
      const session = decodeSession(row.session);
      let progress = decodeProgress(row.progress);
      // What the move may carry: once packed, what the old machine said it
      // packed (the session, its workers and their subagents)
      let carried = decodeIds(row.sessions);

      if (!progress.packed) {
        yield* update(id, {
          state: "moving",
          message: `Stopping and packing ${row.title}`,
        });

        const packed = yield* onWorker(from, (client) =>
          client["worker.packSession"]({
            move: decodeMoveId(id),
            session,
            members: decodeIds(row.members),
          }),
        ).pipe(Effect.result);

        if (Result.isFailure(packed))
          return yield* fail(row, packed.failure.message);

        progress = {
          ...progress,
          packed: true,
          left: packed.success.leftBehind,
        };
        carried = packed.success.sessions.map((each) => each.id);

        yield* update(id, {
          title:
            packed.success.sessions.find((each) => each.id === session)
              ?.title ?? row.title,
          sessions: carried,
          progress,
        });
      }

      // A machine that's back before the new one was asked keeps its session
      if (
        progress.handover !== undefined &&
        !progress.landing &&
        (yield* isConnected(from))
      )
        return yield* drop(
          row,
          progress,
          `${yield* label(from)} is back, so ${row.title} stays there`,
        );

      if (progress.landed === null) {
        if (!(yield* isConnected(to))) {
          yield* update(id, {
            state: "waiting",
            message: `Waiting for ${yield* label(to)} to come back`,
          });

          return;
        }

        // Looked again, since finding the new machine took a moment
        if (
          progress.handover !== undefined &&
          !progress.landing &&
          (yield* isConnected(from))
        )
          return yield* drop(
            row,
            progress,
            `${yield* label(from)} is back, so ${row.title} stays there`,
          );

        // From the moment it's asked, a copy may be on the new machine
        progress = { ...progress, landing: true };

        yield* update(id, {
          state: "moving",
          message: `Landing on ${yield* label(to)}`,
          progress,
        });

        // Only now is it certain the old machine's prompts are behind it
        if (progress.handover !== undefined)
          yield* relocation.leftBehind(session);

        const landed = yield* onWorker(to, (client) =>
          client["worker.unpackSession"]({
            move: decodeMoveId(id),
            session,
            from,
            ...(progress.handover !== undefined && {
              carriedOn: { resume: progress.handover.resume },
            }),
          }),
        ).pipe(Effect.result);

        if (Result.isFailure(landed)) {
          // A link that dropped says nothing of what the new machine did, and
          // a landing run again finds what it made: so the pack stays, and
          // the move waits and asks again when the machine is back. Only its
          // own refusal, which undid what it made, ends the move.
          if (landed.failure instanceof Unreachable) {
            yield* update(id, {
              state: "waiting",
              message: `Waiting for ${yield* label(to)} to come back`,
            });

            return;
          }

          return yield* fail(
            row,
            `Couldn't land on ${yield* label(to)}: ${landed.failure.message}`,
          );
        }

        // An older worker lands whatever pack it's handed, so what it landed
        // is checked here before any session is pointed at it
        const arrived = landed.success.sessions.map((each) => each.id);

        if (
          !arrived.includes(session) ||
          !arrived.every((each) => carried.includes(each))
        )
          return yield* fail(
            row,
            `Couldn't land on ${yield* label(to)}: what landed there isn't the copy of this move`,
          );

        progress = { ...progress, landed: landed.success.sessions };

        yield* update(id, { progress });
      }

      if (!progress.relinked) {
        for (const each of progress.landed ?? [])
          yield* relocation.relocate({
            session: each.id,
            machine: to,
            runner: "headless",
            directory: each.directory,
          });

        progress = { ...progress, relinked: true };

        yield* update(id, { progress });
      }

      const toName = yield* label(to);

      yield* update(id, {
        state: "landed",
        message: `Landed on ${toName}; archiving the originals on ${yield* label(from)}`,
      });

      // What was kept for them while they moved goes to where they are now
      yield* relocation.settled(carried);

      if (!(yield* isConnected(from))) return;

      const current = yield* rowOf(id);

      if (current === undefined || !(yield* archive(current))) return;

      yield* update(id, {
        state: "done",
        message: `Moved to ${toName}${leftBehindNote(progress.left)}`,
      });

      yield* note(
        `Moved ${row.title} from ${yield* label(from)} to ${toName}${leftBehindNote(progress.left)}`,
        session,
      );
    });

    const drive = (id: string) =>
      lockOf(id).withPermits(1)(step(id)).pipe(logged("a step"));

    const background = (id: string) =>
      drive(id).pipe(Effect.forkIn(scope), Effect.asVoid);

    const targets = Effect.gen(function* () {
      const all = yield* machines.list();

      return all
        .filter(
          (machine) =>
            machine.placement.takesSessions &&
            machine.capabilities.tools.includes("opencode"),
        )
        .map((machine) => machine.id)
        .toSorted((a, b) => a.localeCompare(b));
    });

    /** The machine a session is on: the one Upkeep placed it on, else the first connected machine whose OpenCode has it. */
    const whereIs = Effect.fnUntraced(function* (
      session: SessionId,
      known: MachineId | undefined,
    ) {
      if (known !== undefined) return known;

      for (const machine of yield* connected) {
        const found = yield* onWorker(machine, (client) =>
          client["worker.transcript"]({ session, limit: 1 }),
        ).pipe(Effect.option);

        if (Option.isSome(found)) return machine;
      }

      return undefined;
    });

    /**
     * The move that has the session now. A landed one only waits to tidy the
     * machine it left, so it's in the way of moving there and nowhere else.
     */
    const clashOf = (
      open: ReadonlyArray<Row>,
      session: SessionId,
      to: MachineId,
    ) =>
      open.find(
        (each) =>
          (each.session === session ||
            decodeIds(each.sessions).includes(session)) &&
          (each.state !== "landed" || each.from_machine === to),
      );

    /**
     * Makes a move from the session's copy, for one whose machine is away:
     * the pack and then the row, so a server that stops between leaves only a
     * pack the next start sweeps. Nothing when there's no copy to use.
     */
    const handOver = Effect.fnUntraced(function* (
      session: Session,
      to: MachineId,
    ) {
      const from = session.machine;
      const id = yield* newId("mv");

      const carried = yield* snapshots
        .copyToMove(session.id, from, decodeMoveId(id))
        .pipe(Effect.orDie);

      if (Option.isNone(carried)) return Option.none<Move>();

      const now = yield* Clock.currentTimeMillis;
      const message = `Carrying ${session.title} on from its copy`;

      yield* sql`INSERT INTO session_moves
        (id, session, title, from_machine, to_machine, state, sessions, members, message, progress, created_at, updated_at)
        VALUES (${id}, ${session.id}, ${session.title}, ${from}, ${to}, 'moving',
          ${encodeIds(carried.value)}, ${encodeIds([])}, ${message},
          ${encodeProgress({
            ...fresh,
            packed: true,
            handover: {
              resume: session.state !== "idle" && session.state !== "ended",
              dropped: false,
            },
          })}, ${now}, ${now})`.pipe(Effect.orDie);

      const made = yield* rowOf(id);

      if (made === undefined) return yield* Effect.die("A move wasn't kept");

      const move = toMove(made);

      yield* PubSub.publish(pubsub, move);
      yield* note(
        `${yield* label(from)} is away, so ${session.title} carries on on ${yield* label(to)}`,
        session.id,
      );
      yield* relocation.republish(session.id);
      yield* background(id);

      return Option.some(move);
    });

    const awayFor = (machine: MachineId) =>
      Effect.gen(function* () {
        const found = yield* machines.get({ machine }).pipe(Effect.option);
        const now = yield* Clock.currentTimeMillis;
        const record = Option.getOrUndefined(found);
        const since = record?.awaySince;

        return {
          record,
          reason: record?.restart?.reason,
          since: awayFrom(
            since === undefined ? undefined : DateTime.toEpochMillis(since),
            started,
          ),
          left: record === undefined ? 0 : leftAt(record),
          now,
        };
      });

    /** A move someone asked for of a session whose machine is away: from its copy, once the old one has stopped. */
    const carryOn = Effect.fnUntraced(function* (
      session: Session,
      from: MachineId,
      to: MachineId,
    ) {
      const offline = `${yield* label(from)} is offline`;

      if (session.role === "coordinator" || session.owner.run !== undefined)
        return yield* refused(
          `${offline}, so its sessions can't move until it's back`,
        );

      if (!(yield* targets).includes(to))
        return yield* refused(
          `${yield* label(to)} isn't a machine sessions move to`,
        );

      const away = yield* awayFor(from);
      const takes = (yield* machines.list()).find((each) => each.id === to);

      if (
        away.record?.capabilities.handover !== true ||
        takes?.capabilities.handover !== true
      )
        return yield* refused(
          `${offline}, and carrying a session on needs a newer worker on both machines`,
        );

      const wait = fenceWait(away.reason);

      if (wait === undefined)
        return yield* refused(
          `Upkeep was stopped by hand on ${yield* label(from)}, so its agents may still be working there. Start Upkeep on it again, or shut it down with Upkeep running`,
        );

      if (away.now - away.since < wait)
        return yield* refused(
          `${offline}. It may not have stopped working yet, so try again in a few minutes`,
        );

      const move = yield* handing.withPermits(1)(
        Effect.gen(function* () {
          const clash = clashOf(yield* openRows, session.id, to);

          if (clash !== undefined)
            return yield* refused(`${session.title} is already moving`);

          return yield* handOver(session, to);
        }),
      );

      if (Option.isNone(move))
        return yield* refused(
          `${offline} and there's no copy of ${session.title} to carry on from`,
        );

      return move.value;
    });

    /** Hands over each session whose machine has been away long enough. */
    const sweep = Effect.gen(function* () {
      const here = yield* connected;

      // A new machine that left before it was asked to land holds nothing, so another is picked
      for (const each of yield* openRows) {
        yield* lockOf(each.id).withPermits(1)(
          Effect.gen(function* () {
            const row = yield* rowOf(each.id);

            if (row === undefined || row.state !== "waiting") return;

            const progress = decodeProgress(row.progress);

            if (
              progress.handover === undefined ||
              progress.landing ||
              (yield* isConnected(row.to_machine))
            )
              return;

            yield* drop(
              row,
              progress,
              `${yield* label(row.to_machine)} went away before ${row.title} got there`,
            );
          }),
        );
      }

      const live = yield* sessions.list({
        states: ["starting", "running", "waiting", "idle", "compacting"],
      });

      const sentTo = yield* relocation.sentTo;

      for (const session of live) {
        if (
          session.queued === true ||
          session.role === "coordinator" ||
          session.owner.run !== undefined ||
          here.includes(session.machine) ||
          (session.state === "idle" && !sentTo.has(session.id))
        )
          continue;

        const away = yield* awayFor(session.machine);
        const wait = handOverWait(away.reason);

        if (
          wait === undefined ||
          away.now - away.since < wait ||
          away.record?.capabilities.handover !== true ||
          !(yield* snapshots.usable(session.id, session.machine))
        )
          continue;

        yield* handing.withPermits(1)(
          Effect.gen(function* () {
            if (
              clashOf(yield* openRows, session.id, session.machine) !==
              undefined
            )
              return;

            const before = yield* sql<Row>`SELECT * FROM session_moves
              WHERE session = ${session.id} AND from_machine = ${session.machine}
              AND state IN ('failed', 'cancelled')`.pipe(Effect.orDie);

            const avoid: Array<MachineId> = [];

            for (const row of before) {
              const progress = decodeProgress(row.progress);

              // Cancelled by a person since the machine left: leave it there
              if (
                row.state === "cancelled" &&
                progress.handover?.dropped === false &&
                row.created_at >= away.left
              )
                return;

              // Refused it a moment ago
              if (
                row.state === "failed" &&
                away.now - row.updated_at < refusedWait
              )
                avoid.push(decodeMachine(row.to_machine));
            }

            // Where an earlier move left it, not tidied yet, its archive is still to come
            for (const row of yield* openRows)
              if (row.session === session.id && row.state === "landed")
                avoid.push(decodeMachine(row.from_machine));

            const to = yield* relocation.placeAway(
              session.id,
              session.machine,
              avoid,
            );

            if (Option.isNone(to)) return;

            yield* handOver(session, to.value);
          }),
        );
      }
    });

    const start = Effect.fn("Moves.start")(function* (input: MoveStart) {
      const known = yield* sessions
        .get({ session: input.session })
        .pipe(Effect.option);

      const row = Option.getOrUndefined(known);

      if (row?.state === "ended")
        return yield* refused(`${row.title} has ended, so it can't move`);

      if (row?.queued === true)
        return yield* refused(
          `${row.title} hasn't started yet, it's ${waitsForRoom(row) ? "waiting for a machine" : "still starting"}, so there's nothing to move`,
        );

      const from = yield* whereIs(input.session, input.from ?? row?.machine);

      if (from === undefined)
        return yield* refused(
          `${input.session} isn't on a machine that's online`,
        );

      if (row !== undefined && row.machine !== from)
        return yield* refused(
          `${row.title} isn't on ${yield* label(from)}, it's on ${yield* label(row.machine)}`,
        );

      const clash = clashOf(yield* openRows, input.session, input.to);

      const title = row?.title ?? input.session;

      if (
        row !== undefined &&
        input.to !== from &&
        clash === undefined &&
        !(yield* isConnected(from))
      )
        return yield* carryOn(row, from, input.to);

      const reason = startRefusal({
        title,
        from,
        to: input.to,
        targets: yield* targets,
        connected: yield* connected,
        clash: clash === undefined ? undefined : toMove(clash),
        names: new Map(
          (yield* machines.list()).flatMap((machine) =>
            machine.name === undefined ? [] : [[machine.id, machine.name]],
          ),
        ),
      });

      if (reason !== undefined) return yield* refused(reason);

      const everyone =
        row === undefined ? [] : yield* sessions.list({ machine: from });

      const members = workersOf(
        input.session,
        everyone.map((each) => ({
          id: each.id,
          parent: each.owner.parent,
          machine: each.machine,
          ended: each.state === "ended",
        })),
        from,
      );

      const id = yield* newId("mv");
      const now = yield* Clock.currentTimeMillis;

      // The old machine says whether it can carry the move before anything is
      // stopped: a refused move leaves the agent working
      const checked = yield* onWorker(from, (client) =>
        client["worker.checkMove"]({ session: input.session, members }),
      ).pipe(Effect.mapError((error) => refused(error.message)));

      if (checked.refusal !== null) return yield* refused(checked.refusal);

      yield* sql`INSERT INTO session_moves
        (id, session, title, from_machine, to_machine, state, sessions, members, message, progress, created_at, updated_at)
        VALUES (${id}, ${input.session}, ${title}, ${from}, ${input.to}, 'moving',
          ${encodeIds([input.session, ...members])}, ${encodeIds(members)},
          ${`Stopping and packing ${title}`}, ${encodeProgress(fresh)}, ${now}, ${now})`.pipe(
        Effect.orDie,
      );

      const made = yield* rowOf(id);

      if (made === undefined) return yield* Effect.die("A move wasn't kept");

      const move = toMove(made);

      yield* PubSub.publish(pubsub, move);
      yield* note(
        `Moving ${title} from ${yield* label(from)} to ${yield* label(input.to)}`,
        input.session,
      );
      yield* background(id);

      return move;
    });

    const list = Effect.fn("Moves.list")(function* () {
      const rows = yield* sql<Row>`SELECT * FROM session_moves`.pipe(
        Effect.orDie,
      );

      const { coordinatorMachine } = yield* infra.settings();
      const now = yield* Clock.currentTimeMillis;
      const here = yield* connected;

      const left = new Map(
        (yield* machines.list()).map((each) => [each.id, leftAt(each)]),
      );

      // The hand over still leaves these be, however long ago it was cancelled
      const leftThere = rows
        .filter((row) => {
          const from = decodeMachine(row.from_machine);

          return (
            row.state === "cancelled" &&
            now - row.updated_at >= shownFor &&
            decodeHandover(row.progress).handover?.dropped === false &&
            !here.includes(from) &&
            row.created_at >= (left.get(from) ?? 0)
          );
        })
        .map(toMove);

      return {
        moves: visible(rows.map(toMove), now),
        targets: yield* targets,
        since: DateTime.makeUnsafe(started),
        ...(coordinatorMachine !== undefined && { keeper: coordinatorMachine }),
        ...(leftThere.length > 0 && { leftThere }),
      } satisfies Moves;
    });

    const cancel = Effect.fn("Moves.cancel")(function* (input: MoveRef) {
      const before = yield* rowOf(input.move);

      if (before === undefined)
        return yield* refused(`There's no move ${input.move}`);

      const early = cancelRefusal(
        decodeState(before.state),
        decodeProgress(before.progress).landing,
      );

      if (early !== undefined) return yield* refused(early);

      return yield* lockOf(input.move).withPermits(1)(
        Effect.gen(function* () {
          const row = yield* rowOf(input.move);

          if (row === undefined)
            return yield* refused(`There's no move ${input.move}`);

          const late = cancelRefusal(
            decodeState(row.state),
            decodeProgress(row.progress).landing,
          );

          if (late !== undefined) return yield* refused(late);

          yield* update(input.move, {
            state: "cancelled",
            message: `Cancelled; ${row.title} is still on ${yield* label(row.from_machine)}`,
          });
          yield* relocation.settled(decodeIds(row.sessions));

          yield* note(
            `Cancelled moving ${row.title} to ${yield* label(row.to_machine)}`,
            decodeSession(row.session),
          );

          const after = yield* rowOf(input.move);

          return toMove(after ?? row);
        }),
      );
    });

    // Packs of moves that aren't going on are of no use to anyone
    yield* packs.sweep(new Set((yield* openRows).map((row) => row.id)));

    // Moves that stopped with the server carry on, and waiting ones land if
    // their machine is back
    for (const row of yield* openRows) yield* background(row.id);

    // A move mid-landing is carried on too: its link may have dropped, with
    // the machine back before the call that failed was heard of; the move's
    // own turn takes the repeat after the step in hand
    yield* channel.changes.pipe(
      Stream.filter((change) => change.connected),
      Stream.runForEach((change) =>
        openRows.pipe(
          Effect.flatMap((rows) =>
            Effect.forEach(
              rows.filter(
                (row) =>
                  ((row.state === "waiting" || row.state === "moving") &&
                    row.to_machine === change.machine) ||
                  (row.from_machine === change.machine &&
                    (row.state === "landed" ||
                      decodeProgress(row.progress).handover !== undefined)),
              ),
              (row) => background(row.id),
              { discard: true },
            ),
          ),
          logged("carrying on after a machine connected"),
        ),
      ),
      Effect.forkScoped,
    );

    yield* Effect.sleep(handOverEvery).pipe(
      Effect.andThen(sweep.pipe(logged("handing over"))),
      Effect.forever,
      Effect.forkScoped,
    );

    return Service.of({
      start,
      list,
      cancel,
      changes: () => Stream.fromPubSub(pubsub),
    });
  }),
);
