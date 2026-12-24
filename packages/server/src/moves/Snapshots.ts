/**
 * The copies of sessions kept for their machines: each one a pack as a move
 * would carry it, in `snapshots` under the state folder (0600 in a 0700
 * folder, as `Packs.ts`), with what the dashboard says about it in
 * `session_snapshots`. A copy is as private as the session, so no route gives
 * it back and nothing logs it. `keeper` drops a copy when its session ends,
 * leaves the machine it was taken on or reaches the machine that holds the
 * copies, and sweeps those and the old at start.
 */
import { MachineId, SessionId } from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import type { MoveId } from "@upkeep/api/moves/Schema";
import type { Session } from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import {
  Context,
  Data,
  DateTime,
  Effect,
  Layer,
  Option,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import type { PlatformError } from "effect/PlatformError";
import { SqlClient } from "effect/sql";
import { filesIn, inMemory, type PackFiles, Packs } from "./Packs.ts";
import { scanPack } from "./scan.ts";

/** How long a copy that's never replaced is kept, checked at start. */
const keptFor = { days: 7 };

interface Row {
  readonly session: string;
  readonly machine: string;
  readonly taken_at: string;
  readonly bytes: number;
  readonly left: string;
  readonly skipped: string | null;
  readonly sessions: string | null;
}

/** What arrived isn't a whole pack that holds the session it's for. */
export class WrongCopy extends Data.TaggedError("WrongCopy") {}

const Ids = Schema.fromJsonString(Schema.Array(SessionId));

const encodeIds = Schema.encodeSync(Ids);
const decodeIds = Schema.decodeUnknownSync(Ids);

export class Snapshots extends Context.Service<
  Snapshots,
  {
    /**
     * Keeps `pack`, a pack's JSON, as the session's copy, replacing any. It's
     * written as it arrives; then `still` is asked, under the lock the writes
     * share, and false keeps nothing. A pack that fails or is empty of bytes
     * keeps nothing either, and one that isn't a whole pack holding the
     * session is `WrongCopy`: each leaves the earlier copy as it was.
     */
    readonly keep: <E>(copy: {
      readonly session: SessionId;
      readonly machine: MachineId;
      readonly pack: Stream.Stream<Uint8Array, E>;
      /** The secrets the pack left on the machine. */
      readonly left: ReadonlyArray<string>;
      readonly still: Effect.Effect<boolean>;
    }) => Effect.Effect<boolean, E | PlatformError | WrongCopy>;
    /** Says why no new copy could be taken, keeping an earlier one from the same machine; `still` as `keep`'s. */
    readonly skip: (
      session: SessionId,
      machine: MachineId,
      reason: string,
      still: Effect.Effect<boolean>,
    ) => Effect.Effect<boolean>;
    /** The sessions a move has leaving their machine, each with where to. */
    readonly leaving: Effect.Effect<ReadonlyMap<string, string>>;
    /** The sessions, each with what's held of it from the machine it's on. */
    readonly attach: (
      sessions: ReadonlyArray<Session>,
    ) => Effect.Effect<ReadonlyArray<Session>>;
    /** Whether there's a copy of the session from `machine` that can be handed over. */
    readonly usable: (
      session: string,
      machine: string,
    ) => Effect.Effect<boolean>;
    /**
     * Makes the session's copy the move's pack and answers the ids it holds,
     * or nothing when there's no copy from `machine`, the one it's on, that
     * can be handed over: one taken before ids were recorded can't.
     */
    readonly copyToMove: (
      session: SessionId,
      machine: MachineId,
      move: MoveId,
    ) => Effect.Effect<Option.Option<ReadonlyArray<SessionId>>, PlatformError>;
    /**
     * Drops the session's copy, unless it's from `on`, the machine that still
     * has a use for it. `on` can be old, so before a copy goes `current` is
     * asked, under the lock the writes share, which machine has that use now.
     */
    readonly remove: (
      session: SessionId,
      on: MachineId | undefined,
      current: Effect.Effect<MachineId | undefined>,
    ) => Effect.Effect<void>;
    /** Deletes every copy but those taken within the last week from the machine their session is on, of the `live` ones. */
    readonly sweep: (
      live: ReadonlyMap<string, MachineId>,
    ) => Effect.Effect<void>;
  }
>()("@upkeep/server/moves/Snapshots") {}

const make = (files: PackFiles) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const packs = yield* Packs;

    // One change at a time to what's kept; an upload arrives outside it
    const writing = Semaphore.makeUnsafe(1);

    const rowOf = (session: string) =>
      sql<Row>`SELECT * FROM session_snapshots WHERE session = ${session}`.pipe(
        Effect.map((rows) => rows[0]),
        Effect.orDie,
      );

    const upsert = (row: Row) =>
      sql`INSERT INTO session_snapshots (session, machine, taken_at, bytes, "left", skipped, sessions)
        VALUES (${row.session}, ${row.machine}, ${row.taken_at}, ${row.bytes}, ${row.left}, ${row.skipped}, ${row.sessions})
        ON CONFLICT (session) DO UPDATE SET machine = excluded.machine, taken_at = excluded.taken_at,
          bytes = excluded.bytes, "left" = excluded."left", skipped = excluded.skipped,
          sessions = excluded.sessions`.pipe(Effect.orDie);

    const drop = (session: string) =>
      files
        .remove(session)
        .pipe(
          Effect.andThen(
            sql`DELETE FROM session_snapshots WHERE session = ${session}`.pipe(
              Effect.orDie,
            ),
          ),
        );

    const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

    const keep = Effect.fn("Snapshots.keep")(function* <E>(copy: {
      readonly session: SessionId;
      readonly machine: MachineId;
      readonly pack: Stream.Stream<Uint8Array, E>;
      readonly left: ReadonlyArray<string>;
      readonly still: Effect.Effect<boolean>;
    }) {
      const scan = scanPack();

      const staged = yield* files.stage(
        copy.session,
        copy.pack.pipe(
          Stream.tap((chunk) => Effect.sync(() => scan.push(chunk))),
        ),
      );

      if (staged.bytes === 0) return false;

      const carried = scan.result();

      if (carried === undefined || !carried.includes(copy.session))
        return yield* Effect.fail(new WrongCopy());

      // The file and its row change together, even if the caller hangs up
      const commit = Effect.gen(function* () {
        if (!(yield* copy.still)) return false;

        yield* staged.commit;
        yield* upsert({
          session: copy.session,
          machine: copy.machine,
          taken_at: yield* now,
          bytes: staged.bytes,
          left: JSON.stringify(copy.left),
          skipped: null,
          sessions: encodeIds(carried.map((id) => SessionId.make(id))),
        });

        return true;
      }).pipe(Effect.uninterruptible);

      return yield* writing.withPermits(1)(commit);
    }, Effect.scoped);

    const skip = Effect.fn("Snapshots.skip")(
      function* (
        session: SessionId,
        machine: MachineId,
        reason: string,
        still: Effect.Effect<boolean>,
      ) {
        if (!(yield* still)) return false;

        const row = yield* rowOf(session);

        if (row !== undefined && row.machine === machine && row.bytes > 0)
          yield* upsert({ ...row, skipped: reason });
        else {
          yield* files.remove(session);
          yield* upsert({
            session,
            machine,
            taken_at: yield* now,
            bytes: 0,
            left: "[]",
            skipped: reason,
            sessions: null,
          });
        }

        return true;
      },
      (effect) => writing.withPermits(1)(effect),
    );

    // A handover, or any move whose new machine was asked to land, has the
    // session leaving: its old machine mustn't carry it on
    const leaving = sql<{
      readonly session: string;
      readonly to_machine: string;
    }>`SELECT session, to_machine FROM session_moves
      WHERE state IN ('moving', 'waiting')
      AND (json_extract(progress, '$.landing') = 1
        OR json_extract(progress, '$.handover') IS NOT NULL)`.pipe(
      Effect.orDie,
      Effect.map(
        (moves) =>
          new Map(
            moves.map((move) => [move.session, move.to_machine] as const),
          ),
      ),
    );

    const attach = Effect.fn("Snapshots.attach")(function* (
      sessions: ReadonlyArray<Session>,
    ) {
      if (sessions.every((session) => session.state === "ended"))
        return sessions;

      const rows = yield* (
        sessions.length === 1
          ? sql<Row>`SELECT * FROM session_snapshots WHERE session = ${sessions[0]?.id ?? ""}`
          : sql<Row>`SELECT * FROM session_snapshots`
      ).pipe(Effect.orDie);

      const held = new Map(rows.map((row) => [row.session, row] as const));

      const going = yield* leaving;

      return sessions.map((listed): Session => {
        const to = going.get(listed.id);

        const session =
          to === undefined
            ? listed
            : Object.assign({}, listed, { movingTo: MachineId.make(to) });

        const row = held.get(session.id);

        return row === undefined ||
          session.state === "ended" ||
          row.machine !== session.machine
          ? session
          : Object.assign({}, session, {
              snapshot: {
                at: DateTime.makeUnsafe(row.taken_at),
                bytes: row.bytes,
                ...(row.skipped !== null && { skipped: row.skipped }),
              },
            });
      });
    });

    /** The ids in the session's copy from `machine`, when it can be handed over. */
    const carriedBy = (session: string, machine: string) =>
      Effect.map(rowOf(session), (row) =>
        row === undefined ||
        row.machine !== machine ||
        row.bytes === 0 ||
        row.sessions === null
          ? Option.none<ReadonlyArray<SessionId>>()
          : Option.some(decodeIds(row.sessions)),
      );

    const usable = (session: string, machine: string) =>
      Effect.map(carriedBy(session, machine), Option.isSome);

    const copyToMove = Effect.fn("Snapshots.copyToMove")(
      function* (session: SessionId, machine: MachineId, move: MoveId) {
        const carried = yield* carriedBy(session, machine);
        const kept = yield* files.read(session);

        if (Option.isNone(carried) || Option.isNone(kept))
          return Option.none<ReadonlyArray<SessionId>>();

        yield* packs.write(move, kept.value);

        return carried;
      },
      (effect) => writing.withPermits(1)(effect),
    );

    const remove = Effect.fn("Snapshots.remove")(
      function* (
        session: SessionId,
        on: MachineId | undefined,
        current: Effect.Effect<MachineId | undefined>,
      ) {
        const row = yield* rowOf(session);

        if (row === undefined || row.machine === on) return;

        if (row.machine !== (yield* current)) yield* drop(session);
      },
      (effect) => writing.withPermits(1)(effect),
    );

    const sweep = Effect.fn("Snapshots.sweep")(
      function* (live: ReadonlyMap<string, MachineId>) {
        const oldest = DateTime.formatIso(
          DateTime.subtract(yield* DateTime.now, keptFor),
        );

        const rows = yield* sql<Row>`SELECT * FROM session_snapshots`.pipe(
          Effect.orDie,
        );

        const kept = new Set<string>();

        for (const row of rows)
          if (live.get(row.session) === row.machine && row.taken_at >= oldest) {
            if (row.bytes > 0) kept.add(row.session);
          } else yield* drop(row.session);

        yield* files.sweep(kept);
      },
      (effect) => writing.withPermits(1)(effect),
    );

    return Snapshots.of({
      keep,
      skip,
      leaving,
      attach,
      usable,
      copyToMove,
      remove,
      sweep,
    });
  });

export const layer = Layer.effect(
  Snapshots,
  filesIn("snapshots").pipe(Effect.flatMap(make)),
);

/** With the copies kept in memory, for the service tests. */
export const layerMemory = Layer.effect(
  Snapshots,
  Effect.suspend(() => make(inMemory())),
);

export const keeper = Layer.effectDiscard(
  Effect.gen(function* () {
    const sessions = yield* Sessions.Service;
    const infra = yield* Infra.Service;
    const snapshots = yield* Snapshots;

    /** Whether a session still needs a copy: it's going on, away from the machine that holds them. */
    const wanted = (session: Session, holder: MachineId | undefined) =>
      session.state !== "ended" && session.machine !== holder;

    const { coordinatorMachine } = yield* infra.settings();

    const live = yield* sessions.list({
      states: ["starting", "running", "waiting", "idle", "compacting"],
    });

    yield* snapshots.sweep(
      new Map(
        live
          .filter((session) => wanted(session, coordinatorMachine))
          .map((session) => [session.id, session.machine]),
      ),
    );

    /** The machine that still has a use for a copy of the session, if any. */
    const usedOn = (session: Session) =>
      infra
        .settings()
        .pipe(
          Effect.map((settings) =>
            wanted(session, settings.coordinatorMachine)
              ? session.machine
              : undefined,
          ),
        );

    yield* sessions.changes().pipe(
      Stream.runForEach((session) =>
        usedOn(session).pipe(
          Effect.flatMap((on) =>
            snapshots.remove(
              session.id,
              on,
              sessions
                .get({ session: session.id })
                .pipe(Effect.orDie, Effect.flatMap(usedOn)),
            ),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning(`Couldn't drop ${session.id}'s copy`, cause),
          ),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
  }),
);
