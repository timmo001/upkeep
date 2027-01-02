/**
 * The live state both `Machines.Service` and `Channel` share: which
 * connection is each machine's, in memory and never stored. A connection is
 * unusable until its worker's hello succeeds on it (`ready`); then it is the
 * machine's, and an older one for the same machine is closed first. Every
 * change runs under one permit and is published in the order it happened, so
 * a machine's changes alternate connected and disconnected. Each connection's
 * latest load reading is kept here too.
 */
import type { MachineId } from "@upkeep/api/ids";
import type { LoadLimits } from "@upkeep/api/infra/Schema";
import { Service as Log } from "@upkeep/api/log/Service";
import { wentAway } from "@upkeep/api/machines/away";
import { type MachineLoad, Restart } from "@upkeep/api/machines/Schema";
import {
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  PubSub,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import type { Change, WorkerClient } from "./Channel.ts";
import { judge, staleAfter, type Verdict } from "./load.ts";

const decodeRestart = Schema.decodeUnknownOption(
  Schema.fromJsonString(Restart),
);

export interface Connection {
  readonly number: number;
  readonly machine: MachineId;
  readonly client: WorkerClient;
  /** Closes the real socket under the link. */
  readonly close: Effect.Effect<void>;
  readonly isOpen: () => boolean;
}

/** A machine's latest report, with what the server made of it. */
export interface Reported {
  readonly reading: MachineLoad;
  readonly at: number;
  readonly verdict: Verdict;
}

/** How long a session just placed counts against its machine, before its reading shows it. */
export const reservationTtl = 30_000;

/** The connection a request arrived on, provided by the channel's middleware so `hello` knows which one it makes usable. */
export class CurrentConnection extends Context.Service<
  CurrentConnection,
  Connection
>()("@upkeep/server/machines/CurrentConnection") {}

export class Connections extends Context.Service<
  Connections,
  {
    readonly next: Effect.Effect<number>;
    /**
     * Stores what the worker said, then makes the connection the machine's,
     * closing an older one, all under the one permit so a concurrent `evict`
     * can't land between the two. If its link has already closed by then, the
     * machine is away from now, unless another link of its own is live.
     */
    readonly ready: (
      connection: Connection,
      persist: Effect.Effect<void>,
    ) => Effect.Effect<void>;
    /**
     * The link has closed: forgets the connection if it's still the machine's,
     * and stamps `last_seen`. A link the worker dropped (`dropped`, rather than
     * the server ending it) leaves the machine away, since when, and the Log
     * says why: the restart its worker announced, else the link was lost.
     */
    readonly closed: (
      connection: Connection,
      dropped: boolean,
    ) => Effect.Effect<void>;
    /** Closes and forgets the machine's connection, if it has one, then runs `persist` under the same permit. */
    readonly evict: (
      machine: MachineId,
      persist: Effect.Effect<void>,
    ) => Effect.Effect<void>;
    /**
     * Keeps a machine's latest reading and its verdict, only from the
     * connection that's its own. Gone when that connection goes.
     */
    readonly report: (
      connection: Connection,
      reading: MachineLoad,
      limits: LoadLimits,
    ) => Effect.Effect<void>;
    /** Each machine's latest report that isn't stale. */
    readonly loads: Effect.Effect<ReadonlyMap<MachineId, Reported>>;
    /** Each connection's latest report however old, so one that stopped reporting is told from one that never did. */
    readonly reported: Effect.Effect<ReadonlyMap<MachineId, Reported>>;
    /** When each connected machine's link opened. */
    readonly since: Effect.Effect<ReadonlyMap<MachineId, number>>;
    /** How many sessions each machine was given in the last `reservationTtl`. */
    readonly reserved: Effect.Effect<ReadonlyMap<MachineId, number>>;
    /** Counts a session about to start there; forgotten when its connection goes. */
    readonly reserve: (machine: MachineId) => Effect.Effect<void>;
    /** Drops the newest reservation: the session it counted didn't start. */
    readonly release: (machine: MachineId) => Effect.Effect<void>;
    /** Emits when something a machine list shows may have changed. */
    readonly moved: Stream.Stream<void>;
    /** Says a machine list may have changed. */
    readonly touch: Effect.Effect<void>;
    readonly get: (
      machine: MachineId,
    ) => Effect.Effect<Option.Option<Connection>>;
    readonly connected: Effect.Effect<ReadonlyArray<MachineId>>;
    readonly changes: Stream.Stream<Change>;
  }
>()("@upkeep/server/machines/Connections") {}

export const layer = Layer.effect(
  Connections,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const log = yield* Log;
    const counter = yield* Ref.make(0);
    const live = yield* Ref.make<ReadonlyMap<MachineId, Connection>>(new Map());
    const permit = yield* Semaphore.make(1);

    const opened = yield* Ref.make<ReadonlyMap<MachineId, number>>(new Map());

    const reports = yield* Ref.make<ReadonlyMap<MachineId, Reported>>(
      new Map(),
    );

    const given = yield* Ref.make<
      ReadonlyMap<MachineId, ReadonlyArray<number>>
    >(new Map());

    const pubsub = yield* Effect.acquireRelease(
      PubSub.unbounded<Change>(),
      PubSub.shutdown,
    );

    // A missed one says nothing more than the next, so only the latest is kept
    const nudges = yield* Effect.acquireRelease(
      PubSub.sliding<void>(1),
      PubSub.shutdown,
    );

    const touch = Effect.asVoid(PubSub.publish(nudges, undefined));

    const announce = (machine: MachineId, connected: boolean) =>
      PubSub.publish(pubsub, { machine, connected }).pipe(
        Effect.andThen(touch),
      );

    const without =
      <A>(machine: MachineId) =>
      (map: ReadonlyMap<MachineId, A>) => {
        const next = new Map(map);

        next.delete(machine);

        return next;
      };

    const remove = (machine: MachineId) =>
      Ref.update(live, without<Connection>(machine)).pipe(
        Effect.andThen(Ref.update(reports, without<Reported>(machine))),
        Effect.andThen(
          Ref.update(given, without<ReadonlyArray<number>>(machine)),
        ),
      );

    /** The reservations still counting, dropping the rest. */
    const recent = (now: number) =>
      Ref.updateAndGet(
        given,
        (map) =>
          new Map(
            [...map].flatMap(([machine, times]) => {
              const left = times.filter((at) => now - at < reservationTtl);

              return left.length === 0 ? [] : [[machine, left] as const];
            }),
          ),
      );

    const reserved = Effect.gen(function* () {
      const all = yield* recent(yield* Clock.currentTimeMillis);

      return new Map(
        [...all].map(([machine, times]) => [machine, times.length]),
      );
    });

    const reserve = (machine: MachineId) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        yield* recent(now);
        yield* Ref.update(given, (map) =>
          new Map(map).set(machine, [...(map.get(machine) ?? []), now]),
        );
      });

    const release = (machine: MachineId) =>
      Ref.update(given, (map) =>
        new Map(map).set(machine, (map.get(machine) ?? []).slice(0, -1)),
      );

    const report = (
      connection: Connection,
      reading: MachineLoad,
      limits: LoadLimits,
    ) =>
      permit.withPermit(
        Effect.gen(function* () {
          const current = (yield* Ref.get(live)).get(connection.machine);

          if (current?.number !== connection.number) return;

          const now = yield* Clock.currentTimeMillis;
          const last = (yield* Ref.get(reports)).get(connection.machine);

          const before =
            last !== undefined && now - last.at <= staleAfter
              ? last.verdict
              : undefined;

          yield* Ref.update(reports, (map) =>
            new Map(map).set(connection.machine, {
              reading,
              at: now,
              verdict: judge(before, reading, now, limits, connection.machine),
            }),
          );
          yield* touch;
        }),
      );

    const loads = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      return new Map(
        [...(yield* Ref.get(reports))].filter(
          ([, each]) => now - each.at <= staleAfter,
        ),
      );
    });

    const ready = (connection: Connection, persist: Effect.Effect<void>) =>
      permit.withPermit(
        // A dropped link interrupts the hello, which mustn't end it once saved
        Effect.uninterruptible(
          Effect.gen(function* () {
            yield* persist;

            if (!connection.isOpen()) {
              // Another link's own `closed` says when the machine went
              if ((yield* Ref.get(live)).has(connection.machine)) return;

              const now = DateTime.formatIso(yield* DateTime.now);

              yield* sql`UPDATE machines SET away_since = ${now}
                WHERE id = ${connection.machine}`.pipe(Effect.orDie);

              return yield* touch;
            }

            const old = (yield* Ref.get(live)).get(connection.machine);

            if (old?.number === connection.number) return;

            if (old !== undefined) {
              yield* remove(connection.machine);
              yield* old.close;
              yield* announce(connection.machine, false);
            }

            const now = yield* Clock.currentTimeMillis;

            yield* Ref.update(opened, (map) =>
              new Map(map).set(connection.machine, now),
            );
            yield* Ref.update(live, (map) =>
              new Map(map).set(connection.machine, connection),
            );
            yield* announce(connection.machine, true);
          }),
        ),
      );

    const closed = (connection: Connection, dropped: boolean) =>
      permit.withPermit(
        Effect.gen(function* () {
          const current = (yield* Ref.get(live)).get(connection.machine);

          if (current?.number !== connection.number) return;

          yield* remove(connection.machine);

          const at = yield* DateTime.now;
          const now = DateTime.formatIso(at);

          const [row] = yield* sql<{
            readonly version: string;
            readonly restart: string | null;
          }>`UPDATE machines SET last_seen = ${now},
            away_since = ${dropped ? now : null}
            WHERE id = ${connection.machine} RETURNING version, restart`.pipe(
            Effect.orDie,
          );

          if (dropped && row !== undefined)
            yield* log.append({
              kind: "system",
              text: wentAway(connection.machine, {
                version: row.version,
                ...Option.match(
                  row.restart === null
                    ? Option.none()
                    : decodeRestart(row.restart),
                  {
                    onNone: () => ({}),
                    onSome: (restart) => ({ restart }),
                  },
                ),
              }),
              notable: true,
              level: "info",
            });

          yield* announce(connection.machine, false);
        }),
      );

    const evict = (machine: MachineId, persist: Effect.Effect<void>) =>
      permit.withPermit(
        Effect.gen(function* () {
          const current = (yield* Ref.get(live)).get(machine);

          if (current !== undefined) {
            yield* remove(machine);
            yield* current.close;
            yield* announce(machine, false);
          }

          yield* persist;
        }),
      );

    return Connections.of({
      next: Ref.updateAndGet(counter, (n) => n + 1),
      ready,
      closed,
      evict,
      report,
      loads,
      reported: Ref.get(reports),
      since: Ref.get(opened),
      reserved,
      release,
      reserve,
      moved: Stream.fromPubSub(nudges),
      touch,
      get: (machine) =>
        Ref.get(live).pipe(
          Effect.map((map) => Option.fromNullishOr(map.get(machine))),
        ),
      connected: Ref.get(live).pipe(
        Effect.map((map) => [...map.keys()].toSorted()),
      ),
      changes: Stream.fromPubSub(pubsub),
    });
  }),
);
