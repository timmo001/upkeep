/**
 * The store's baseline: the one migration the rebuild starts from. It runs
 * every service's statements in a fixed order, in one transaction, then
 * writes the schema generation marker. The restore check refuses any store
 * without this marker, so a legacy store can't be restored into the rebuild
 * by mistake. Running it again changes nothing.
 *
 * The order is Infra's tables first, then each service in the order its
 * part is built, so a later service's foreign keys find their tables.
 */
import { schemaGeneration } from "@upkeep/api/infra/Schema";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import * as automations from "../automations/schema.ts";
import * as backups from "../backups/schema.ts";
import * as checks from "../checks/schema.ts";
import * as coordinators from "../coordinators/schema.ts";
import * as github from "../github/schema.ts";
import * as held from "../held/schema.ts";
import * as inbox from "../inbox/schema.ts";
import * as live from "../live/schema.ts";
import * as log from "../log/schema.ts";
import * as machines from "../machines/schema.ts";
import * as notifier from "../notifier/schema.ts";
import * as pairing from "../pairing/schema.ts";
import * as runs from "../runs/schema.ts";
import * as sessions from "../sessions/schema.ts";
import * as settings from "../settings/schema.ts";
import * as tokens from "../tokens/schema.ts";
import * as wiki from "../wiki/schema.ts";
import * as work from "../work/schema.ts";

/** Every service's statements, in the order the baseline runs them. */
export const order = [
  ["settings", settings],
  ["tokens", tokens],
  ["pairing", pairing],
  ["backups", backups],
  ["log", log],
  ["coordinators", coordinators],
  ["work", work],
  ["held", held],
  ["checks", checks],
  ["automations", automations],
  ["runs", runs],
  ["machines", machines],
  ["github", github],
  ["notifier", notifier],
  ["sessions", sessions],
  ["live", live],
  ["wiki", wiki],
  ["inbox", inbox],
] as const;

/** Where the generation marker lives. Every other table belongs to a service. */
const meta = `CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT`;

export const baseline = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql.unsafe(meta);

      for (const [, schema] of order) {
        for (const statement of schema.statements) yield* sql.unsafe(statement);
      }

      yield* sql`INSERT INTO meta (key, value) VALUES ('generation', ${schemaGeneration})
        ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
    }),
  );
});

/** The store's generation marker, or `undefined` for a store without one, such as the legacy store. */
export const generation = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const tables = yield* sql<{
    readonly name: string;
  }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'`;

  if (tables.length === 0) return undefined;

  const rows = yield* sql<{
    readonly value: string;
  }>`SELECT value FROM meta WHERE key = 'generation'`;

  return rows[0]?.value;
});
