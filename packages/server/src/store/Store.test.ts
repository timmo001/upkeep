/**
 * The store runs the baseline when it opens and again changes nothing, and
 * a file store with tables but no generation marker, the legacy store, fails
 * to open and is left exactly as it was.
 */
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { BunFileSystem } from "@effect/platform-bun";
import { schemaGeneration } from "@upkeep/api/infra/Schema";
import { Cause, Effect, Exit, FileSystem, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { baseline, generation } from "./baseline.ts";
import * as Config from "./Config.ts";
import * as Store from "./Store.ts";

const tableNames = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    readonly name: string;
  }>`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`;

  return rows.map((row) => row.name);
});

test("the memory store runs the baseline, and running it again changes nothing", async () => {
  const [first, marker, second] = await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* tableNames;
      const marker = yield* generation;

      yield* baseline;

      return [first, marker, yield* tableNames] as const;
    }).pipe(Effect.provide(Store.layerMemory)),
  );

  expect(marker).toBe(schemaGeneration);
  expect(first).toContain("tokens");
  expect(second).toEqual(first);
});

test("a file store doesn't wait for the disk on every commit", async () => {
  const [journal, synchronous] = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();

      return yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const journal = yield* sql<{
          readonly journal_mode: string;
        }>`PRAGMA journal_mode`;

        const synchronous = yield* sql<{
          readonly synchronous: number;
        }>`PRAGMA synchronous`;

        return [journal[0]?.journal_mode, synchronous[0]?.synchronous] as const;
      }).pipe(
        Effect.provide(
          Store.layer.pipe(Layer.provide(Config.layerTest({ stateDir }))),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer)),
  );

  expect(journal).toBe("wal");
  expect(synchronous).toBe(1);
});

test("a legacy file store fails to open and its bytes stay unchanged", async () => {
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const file = `${stateDir}/server.db`;

      const legacy = new Database(file);
      legacy.run("CREATE TABLE runs (id TEXT PRIMARY KEY)");
      legacy.run("INSERT INTO runs (id) VALUES ('one')");
      legacy.close();

      const before = yield* fs.readFile(file);

      const exit = yield* Layer.build(Store.layer).pipe(
        Effect.provide(Config.layerTest({ stateDir })),
        Effect.exit,
      );

      return {
        exit,
        same: Buffer.compare(before, yield* fs.readFile(file)) === 0,
        files: yield* fs.readDirectory(stateDir),
      };
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer)),
  );

  expect(Exit.isFailure(outcome.exit)).toBe(true);

  if (Exit.isFailure(outcome.exit))
    expect(Cause.pretty(outcome.exit.cause)).toContain("server.db");

  expect(outcome.same).toBe(true);
  expect(outcome.files).toEqual(["server.db"]);
});
