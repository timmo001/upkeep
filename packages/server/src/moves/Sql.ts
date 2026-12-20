/**
 * The Moves service over the store: `layerSql`, the one implementation. It
 * owns the `session_moves` table and an in-process `PubSub` of every move as
 * it changes. A move goes on in the background once `start` has answered:
 * the old machine stops the running turns and packs the session, its workers
 * and their subagents with their folders' changes; the server holds that
 * copy (it survives a restart) until the new machine has it; the new machine
 * lands it and gives each session its handoff; the sessions Upkeep knows are
 * re-pointed at it; and the originals are archived, children first, once the
 * copy has landed. A new machine that's away leaves the move `waiting`, and
 * a move picks up where it stopped when a machine connects or the server
 * starts. Everything the move does to a machine goes through the worker
 * channel; nothing here touches OpenCode or git.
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
import * as Log from "@upkeep/api/log/Service";
import * as Machines from "@upkeep/api/machines/Service";
import {
  type Move,
  MoveId as MoveIdSchema,
  MoveRefused,
  type MoveRef,
  type Moves,
  type MoveStart,
  MoveState,
  MoveStepFailed,
  Pack,
  type Pack as PackType,
  moveEnded,
} from "@upkeep/api/moves/Schema";
import { Service } from "@upkeep/api/moves/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import {
  Clock,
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
import { newId } from "../store/ids.ts";
import {
  cancelRefusal,
  capitalise,
  startRefusal,
  visible,
  workersOf,
} from "./plan.ts";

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
  readonly held: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

const Ids = Schema.Array(SessionId);

/** What a move has done so far, so a repeated step skips it. */
const Progress = Schema.Struct({
  /** Where each session landed, once the new machine has them. */
  landed: Schema.NullOr(
    Schema.Array(Schema.Struct({ id: SessionId, directory: Schema.String })),
  ),
  /** The sessions Upkeep knows are pointed at the new machine. */
  relinked: Schema.Boolean,
  /** The originals archived on the old machine, children first. */
  archived: Ids,
});

type Progress = typeof Progress.Type;

const fresh: Progress = { landed: null, relinked: false, archived: [] };

const idsJson = Schema.fromJsonString(Ids);
const progressJson = Schema.fromJsonString(Progress);
const packJson = Schema.fromJsonString(Pack);

const decodeIds = Schema.decodeUnknownSync(idsJson);
const encodeIds = Schema.encodeSync(idsJson);
const decodeProgress = Schema.decodeUnknownSync(progressJson);
const encodeProgress = Schema.encodeSync(progressJson);
const decodePack = Schema.decodeUnknownSync(packJson);
const encodePack = Schema.encodeSync(packJson);
const decodeState = Schema.decodeUnknownSync(MoveState);
const decodeMoveId = Schema.decodeUnknownSync(MoveIdSchema);
const decodeMachine = Schema.decodeUnknownSync(MachineIdSchema);
const decodeSession = Schema.decodeUnknownSync(SessionId);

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
});

const isTransport = (error: { readonly _tag: string }) =>
  Predicate.isTagged(error, "RpcClientError");

/** What a step changes on a move's row. Left out, a field stays. */
interface Patch {
  readonly state?: Move["state"];
  readonly title?: string;
  readonly sessions?: ReadonlyArray<SessionId>;
  readonly message?: string | null;
  readonly progress?: Progress;
  /** The pack to hold, or null once it's no longer needed. */
  readonly held?: PackType | null;
}

export const layerSql = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const log = yield* Log.Service;
    const machines = yield* Machines.Service;
    const sessions = yield* Sessions.Service;
    const channel = yield* Channel;
    const scope = yield* Effect.scope;

    const pubsub = yield* Effect.acquireRelease(
      PubSub.unbounded<Move>(),
      PubSub.shutdown,
    );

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

      const held =
        patch.held === undefined
          ? row.held
          : patch.held === null
            ? null
            : encodePack(patch.held);

      yield* sql`UPDATE session_moves SET
          state = ${patch.state ?? row.state},
          title = ${patch.title ?? row.title},
          sessions = ${patch.sessions === undefined ? row.sessions : encodeIds(patch.sessions)},
          message = ${patch.message === undefined ? row.message : patch.message},
          progress = ${patch.progress === undefined ? row.progress : encodeProgress(patch.progress)},
          held = ${held},
          updated_at = ${now}
        WHERE id = ${id}`.pipe(Effect.orDie);

      const after = yield* rowOf(id);

      if (after !== undefined) yield* PubSub.publish(pubsub, toMove(after));
    });

    const connected = channel.connected;

    const isConnected = (machine: string) =>
      Effect.map(connected, (all) => all.some((each) => each === machine));

    /** A call on a machine's worker, retried over a dropped link; no worker or a dead link is a failed step. */
    const onWorker = <A, E extends { readonly _tag: string }>(
      machine: MachineId,
      call: (
        client: WorkerClient,
      ) => Effect.Effect<A, E | RpcClientError.RpcClientError>,
    ): Effect.Effect<A, MoveStepFailed> =>
      Effect.gen(function* () {
        const client = yield* channel.worker(machine);

        if (Option.isNone(client))
          return yield* new MoveStepFailed({
            message: `${capitalise(machine)} is offline`,
          });

        return yield* call(client.value);
      }).pipe(
        Effect.retry({
          schedule: Schedule.spaced("1 second"),
          times: 3,
          while: isTransport,
        }),
        Effect.mapError((error) =>
          Predicate.isTagged(error, "RpcClientError")
            ? new MoveStepFailed({
                message: `The link to ${capitalise(machine)} dropped`,
              })
            : error instanceof MoveStepFailed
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

    const fail = Effect.fnUntraced(function* (row: Row, message: string) {
      yield* update(row.id, { state: "failed", message, held: null });
      yield* note(
        `Moving ${row.title} to ${capitalise(row.to_machine)} failed: ${message}`,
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

      let held = row.held === null ? undefined : decodePack(row.held);

      if (held === undefined) {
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

        held = packed.success;

        yield* update(id, {
          title:
            held.sessions.find((each) => each.id === session)?.title ??
            row.title,
          sessions: held.sessions.map((each) => each.id),
          held,
        });
      }

      if (progress.landed === null) {
        if (!(yield* isConnected(to))) {
          yield* update(id, {
            state: "waiting",
            message: `Waiting for ${capitalise(to)} to come back`,
          });

          return;
        }

        yield* update(id, {
          state: "moving",
          message: `Landing on ${capitalise(to)}`,
        });

        const landed = yield* onWorker(to, (client) =>
          client["worker.unpackSession"]({
            move: decodeMoveId(id),
            session,
            from,
            pack: held,
          }),
        ).pipe(Effect.result);

        if (Result.isFailure(landed))
          return yield* fail(
            row,
            `Couldn't land on ${capitalise(to)}: ${landed.failure.message}`,
          );

        progress = { ...progress, landed: landed.success.sessions };

        yield* update(id, { progress });
      }

      if (!progress.relinked) {
        for (const each of progress.landed ?? []) {
          const known = yield* sessions
            .get({ session: each.id })
            .pipe(Effect.option);

          if (Option.isNone(known)) continue;

          yield* sessions
            .link({
              session: each.id,
              machine: to,
              runner: "headless",
              directory: each.directory,
            })
            .pipe(
              Effect.catchTag("LinkFailed", (error) =>
                Effect.logWarning(
                  `Moves: ${each.id} landed but wasn't pointed at ${to}: ${error.message}`,
                ),
              ),
            );
        }

        progress = { ...progress, relinked: true };

        yield* update(id, { progress });
      }

      yield* update(id, {
        state: "landed",
        message: `Landed on ${capitalise(to)}; archiving the originals on ${capitalise(from)}`,
      });

      if (!(yield* isConnected(from))) return;

      const current = yield* rowOf(id);

      if (current === undefined || !(yield* archive(current))) return;

      yield* update(id, {
        state: "done",
        message: `Moved to ${capitalise(to)}`,
        held: null,
      });

      yield* note(
        `Moved ${row.title} from ${capitalise(from)} to ${capitalise(to)}`,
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

    const start = Effect.fn("Moves.start")(function* (input: MoveStart) {
      const known = yield* sessions
        .get({ session: input.session })
        .pipe(Effect.option);

      const row = Option.getOrUndefined(known);

      if (row?.state === "ended")
        return yield* refused(`${row.title} has ended, so it can't move`);

      const from = yield* whereIs(input.session, input.from ?? row?.machine);

      if (from === undefined)
        return yield* refused(
          `${input.session} isn't on a machine that's online`,
        );

      if (row !== undefined && row.machine !== from)
        return yield* refused(
          `${row.title} isn't on ${capitalise(from)}, it's on ${capitalise(row.machine)}`,
        );

      const open = yield* openRows;

      const clash = open.find((each) => each.session === input.session);

      const title = row?.title ?? input.session;

      const reason = startRefusal({
        title,
        from,
        to: input.to,
        targets: yield* targets,
        connected: yield* connected,
        clash: clash === undefined ? undefined : toMove(clash),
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

      yield* sql`INSERT INTO session_moves
        (id, session, title, from_machine, to_machine, state, sessions, members, message, progress, held, created_at, updated_at)
        VALUES (${id}, ${input.session}, ${title}, ${from}, ${input.to}, 'moving',
          ${encodeIds([input.session, ...members])}, ${encodeIds(members)},
          ${`Stopping and packing ${title}`}, ${encodeProgress(fresh)}, ${null}, ${now}, ${now})`.pipe(
        Effect.orDie,
      );

      const made = yield* rowOf(id);

      if (made === undefined) return yield* Effect.die("A move wasn't kept");

      const move = toMove(made);

      yield* PubSub.publish(pubsub, move);
      yield* note(
        `Moving ${title} from ${capitalise(from)} to ${capitalise(input.to)}`,
        input.session,
      );
      yield* background(id);

      return move;
    });

    const list = Effect.fn("Moves.list")(function* () {
      const rows = yield* sql<Row>`SELECT * FROM session_moves`.pipe(
        Effect.orDie,
      );

      return {
        moves: visible(rows.map(toMove), yield* Clock.currentTimeMillis),
        targets: yield* targets,
      } satisfies Moves;
    });

    const cancel = Effect.fn("Moves.cancel")(function* (input: MoveRef) {
      const before = yield* rowOf(input.move);

      if (before === undefined)
        return yield* refused(`There's no move ${input.move}`);

      const early = cancelRefusal(decodeState(before.state));

      if (early !== undefined) return yield* refused(early);

      return yield* lockOf(input.move).withPermits(1)(
        Effect.gen(function* () {
          const row = yield* rowOf(input.move);

          if (row === undefined)
            return yield* refused(`There's no move ${input.move}`);

          const late = cancelRefusal(decodeState(row.state));

          if (late !== undefined) return yield* refused(late);

          yield* update(input.move, {
            state: "cancelled",
            message: `Cancelled; ${row.title} is still on ${capitalise(row.from_machine)}`,
            held: null,
          });

          yield* note(
            `Cancelled moving ${row.title} to ${capitalise(row.to_machine)}`,
            decodeSession(row.session),
          );

          const after = yield* rowOf(input.move);

          return toMove(after ?? row);
        }),
      );
    });

    // Moves that stopped with the server carry on, and waiting ones land if
    // their machine is back
    for (const row of yield* openRows) yield* background(row.id);

    yield* channel.changes.pipe(
      Stream.filter((change) => change.connected),
      Stream.runForEach((change) =>
        openRows.pipe(
          Effect.flatMap((rows) =>
            Effect.forEach(
              rows.filter(
                (row) =>
                  (row.state === "waiting" &&
                    row.to_machine === change.machine) ||
                  (row.state === "landed" &&
                    row.from_machine === change.machine),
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

    return Service.of({
      start,
      list,
      cancel,
      changes: () => Stream.fromPubSub(pubsub),
    });
  }),
);
