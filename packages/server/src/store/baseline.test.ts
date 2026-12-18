/**
 * The baseline writes the generation marker the restore check relies on,
 * running it twice changes nothing, and a store without it, as the legacy
 * store is, reads as having none.
 */
import { expect, test } from "bun:test";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { schemaGeneration } from "@upkeep/api/infra/Schema";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { baseline, generation } from "./baseline.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

test("the baseline writes the generation marker, and again changes nothing", async () => {
  const marker = await run(
    Effect.gen(function* () {
      yield* baseline;
      yield* baseline;

      return yield* generation;
    }),
  );

  expect(marker).toBe(schemaGeneration);
});

test("a store the baseline never ran on has no generation", async () => {
  const marker = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`CREATE TABLE runs (id TEXT PRIMARY KEY)`;

      return yield* generation;
    }),
  );

  expect(marker).toBeUndefined();
});
