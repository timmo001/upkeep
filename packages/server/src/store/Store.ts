/**
 * The one SQL client for the server: `SqliteClient` over `<stateDir>/server.db`,
 * or `:memory:` for tests. On acquire it checks the store before touching
 * it: a file with tables but no generation marker is the legacy store, and
 * the layer dies naming it rather than running the baseline over it. Only
 * then does it set WAL, how commits sync, foreign keys and the busy timeout
 * (WAL is set after the check so a refused store's bytes are never changed)
 * and run the baseline.
 */
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Effect, FileSystem, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { SqlError } from "effect/sql/SqlError";
import { baseline, generation } from "./baseline.ts";
import { ServerConfig } from "./Config.ts";

/** A store failure is a defect in every Infra operation: none of them has it in its interface. */
export const orDieSql = <A, E, R>(effect: Effect.Effect<A, E | SqlError, R>) =>
  Effect.catchIf(effect, (error) => error instanceof SqlError, Effect.die);

// The spec makes every store failure on open a defect, so a refused or
// unopenable store stops the server rather than flowing as a typed error.
const open = (filename: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const tables = yield* sql<{
      readonly total: number;
    }>`SELECT count(*) AS total FROM sqlite_master WHERE type = 'table'`;

    if ((tables[0]?.total ?? 0) > 0 && (yield* generation) === undefined) {
      return yield* Effect.die(
        new Error(
          `${filename} is a legacy store with no schema generation marker; Upkeep won't run its baseline over it`,
        ),
      );
    }

    yield* sql.unsafe("PRAGMA journal_mode = WAL");
    // The default, FULL, waits for the disk on every commit, and the server's
    // one thread with it. NORMAL waits only at a checkpoint: a power cut can
    // lose the last few writes, but never leaves the store broken.
    yield* sql.unsafe("PRAGMA synchronous = NORMAL");
    yield* sql.unsafe("PRAGMA foreign_keys = ON");
    yield* sql.unsafe("PRAGMA busy_timeout = 5000");
    yield* baseline;
    // oxlint-disable-next-line timmo-effect/no-ordie-in-service-construction
  }).pipe(Effect.orDie);

const make = (filename: string) =>
  Layer.effectDiscard(open(filename)).pipe(
    Layer.provideMerge(SqliteClient.layer({ filename, disableWAL: true })),
    // oxlint-disable-next-line timmo-effect/no-ordie-in-service-construction
    Layer.orDie,
  );

/** The store in the state directory, made if it's missing. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;

    yield* fs.makeDirectory(stateDir, { recursive: true });

    return make(`${stateDir}/server.db`);
    // oxlint-disable-next-line timmo-effect/no-ordie-in-service-construction
  }).pipe(Effect.orDie),
);

/** The same store over `:memory:`, for tests. */
export const layerMemory = make(":memory:");
