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
import * as moves from "../moves/schema.ts";
import * as notifier from "../notifier/schema.ts";
import * as pairing from "../pairing/schema.ts";
import * as requests from "../requests/schema.ts";
import * as runs from "../runs/schema.ts";
import * as sessions from "../sessions/schema.ts";
import * as settings from "../settings/schema.ts";
import * as sidebar from "../sidebar/schema.ts";
import * as summary from "../summary/schema.ts";
import * as tokens from "../tokens/schema.ts";
import * as wiki from "../wiki/schema.ts";
import * as work from "../work/schema.ts";
import { newId } from "./ids.ts";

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
  ["moves", moves],
  ["github", github],
  ["notifier", notifier],
  ["sessions", sessions],
  ["live", live],
  ["wiki", wiki],
  ["inbox", inbox],
  ["sidebar", sidebar],
  ["requests", requests],
  ["summary", summary],
] as const;

/** Where the generation marker and the server's id live. Every other table belongs to a service. */
const meta = `CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT`;

/**
 * A column added to a table a store may already have. A service lists these
 * as `columns` in its `schema.ts`, after the `CREATE TABLE` it belongs to,
 * and the baseline adds each one that's missing, so a fresh store and an
 * older one end up the same. Only nullable columns, or ones with a constant
 * default, can be added this way.
 */
export interface Column {
  readonly table: string;
  readonly name: string;
  /** The type and any default, as in a `CREATE TABLE`: `TEXT`, `INTEGER NOT NULL DEFAULT 0`. */
  readonly type: string;
}

export const baseline = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql.unsafe(meta);

      for (const [, schema] of order) {
        for (const statement of schema.statements) yield* sql.unsafe(statement);

        for (const column of "columns" in schema ? schema.columns : []) {
          const present = yield* sql.unsafe<{
            readonly name: string;
          }>(`PRAGMA table_info(${column.table})`);

          if (!present.some((each) => each.name === column.name))
            yield* sql.unsafe(
              `ALTER TABLE ${column.table} ADD COLUMN ${column.name} ${column.type}`,
            );
        }
      }

      yield* sql`INSERT INTO meta (key, value) VALUES ('generation', ${schemaGeneration})
        ON CONFLICT (key) DO UPDATE SET value = excluded.value`;

      yield* sql`INSERT INTO meta (key, value) VALUES ('id', ${yield* newId("srv")})
        ON CONFLICT (key) DO NOTHING`;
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

/** The server's lasting id, made with its store, so a restart or a restore keeps it. */
export const serverId = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    readonly value: string;
  }>`SELECT value FROM meta WHERE key = 'id'`;

  return rows[0]?.value ?? (yield* Effect.die("The store has no server id"));
});
