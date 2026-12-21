/**
 * The live state both `Machines.Service` and `Channel` share: which
 * connection is each machine's, in memory and never stored. A connection is
 * unusable until its worker's hello succeeds on it (`ready`); then it is the
 * machine's, and an older one for the same machine is closed first. Every
 * change runs under one permit and is published in the order it happened, so
 * a machine's changes alternate connected and disconnected.
 */
import type { MachineId } from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import { wentAway } from "@upkeep/api/machines/away";
import { Restart } from "@upkeep/api/machines/Schema";
import {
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
     * can't land between the two. Does nothing past `persist` if its link has
     * already closed.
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

    const pubsub = yield* Effect.acquireRelease(
      PubSub.unbounded<Change>(),
      PubSub.shutdown,
    );

    const announce = (machine: MachineId, connected: boolean) =>
      PubSub.publish(pubsub, { machine, connected });

    const remove = (machine: MachineId) =>
      Ref.update(live, (map) => {
        const next = new Map(map);

        next.delete(machine);

        return next;
      });

    const ready = (connection: Connection, persist: Effect.Effect<void>) =>
      permit.withPermit(
        Effect.gen(function* () {
          yield* persist;

          if (!connection.isOpen()) return;

          const old = (yield* Ref.get(live)).get(connection.machine);

          if (old?.number === connection.number) return;

          if (old !== undefined) {
            yield* remove(connection.machine);
            yield* old.close;
            yield* announce(connection.machine, false);
          }

          yield* Ref.update(live, (map) =>
            new Map(map).set(connection.machine, connection),
          );
          yield* announce(connection.machine, true);
        }),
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
