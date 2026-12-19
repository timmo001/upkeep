/**
 * The legacy store as the import reads it: opened read-only, and its tables
 * paged by row id so a big one never sits in memory. Each table the import
 * understands has a lenient row schema, so a column the old store left null
 * or an old row with extra columns decodes, while one that can't be read at
 * all comes back as `Unreadable` for the ledger to count and the export to
 * keep. The old store is never written.
 */
import { SqliteClient } from "@effect/sql-sqlite-bun";
import type { Json } from "@upkeep/api/ids";
import { Effect, Option, Predicate, Schema } from "effect";
import { Reactivity } from "effect/reactivity";
import type { Scope } from "effect";
import type { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";

export type Legacy = SqlClient.SqlClient;

/** What a SQLite cell holds. */
export type Cell = string | number | bigint | boolean | Uint8Array | null;

export type Raw = Readonly<Record<string, Cell>>;

/** Opens the legacy file read-only; closed with the scope. */
export const openLegacy = (
  filename: string,
): Effect.Effect<Legacy, SqlError, Scope.Scope> =>
  SqliteClient.make({ filename, readonly: true, disableWAL: true }).pipe(
    Effect.provide(Reactivity.layer),
  );

const text = Schema.NullishOr(Schema.String);
const int = Schema.NullishOr(Schema.Finite);

export const RunRow = Schema.Struct({
  id: Schema.String,
  job: Schema.String,
  state: Schema.String,
  release_repo: text,
  scope_repo: text,
  queued_at: Schema.Finite,
  started_at: int,
  finished_at: int,
  error: text,
  attention: int,
  summary: text,
});

export const LogLineRow = Schema.Struct({
  run_id: Schema.String,
  seq: Schema.Finite,
  at: Schema.Finite,
  level: Schema.String,
  message: Schema.String,
});

export const GithubEventRow = Schema.Struct({
  delivery: Schema.String,
  event: Schema.String,
  action: text,
  repo: Schema.String,
  received_at: Schema.Finite,
});

export const TaskRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  state: Schema.String,
  summary: text,
  links: text,
  created_at: Schema.Finite,
  updated_at: Schema.Finite,
  ended_at: int,
});

export const EntryRow = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  detail: text,
  url: text,
  job: text,
  first_at: Schema.Finite,
  last_at: Schema.Finite,
  dismissed_at: int,
});

export const SkillChangeRow = Schema.Struct({
  id: Schema.String,
  repo: Schema.String,
  title: Schema.String,
  reason: Schema.String,
  state: Schema.String,
  at: Schema.Finite,
});

export const ShepherdPrRow = Schema.Struct({
  id: Schema.String,
  repo: Schema.String,
  number: int,
  override: text,
  hours: text,
  state: Schema.String,
  stopped: text,
  added_at: Schema.Finite,
});

export const ShepherdEventRow = Schema.Struct({
  id: Schema.String,
  pr: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  url: text,
  author: text,
  trusted: int,
  at: Schema.Finite,
  run: text,
});

export const ShepherdFixRow = Schema.Struct({
  run: Schema.String,
  pr: Schema.String,
  state: Schema.String,
  outcome: text,
  summary: text,
  pushed: int,
  settled: text,
  at: Schema.Finite,
});

export const WikiEntryRow = Schema.Struct({
  id: Schema.String,
  about: Schema.String,
  text: Schema.String,
  repos: text,
  state: Schema.String,
  note: text,
  at: Schema.Finite,
});

export const NoteRow = Schema.Struct({
  id: Schema.String,
  scope: Schema.String,
  text: Schema.String,
  created_at: Schema.Finite,
  expires_at: int,
  stale_at: int,
});

export const ReleaseReviewRow = Schema.Struct({
  repo: Schema.String,
  scan: text,
  decisions: Schema.String,
  at: Schema.Finite,
});

export const ReleaseRow = Schema.Struct({
  repo: Schema.String,
  tag: Schema.String,
  url: Schema.String,
  seen_at: Schema.Finite,
});

export const SourceStateRow = Schema.Struct({
  repo: Schema.String,
  source: Schema.String,
  link: Schema.String,
  seen: text,
  checked_at: int,
  changed_at: int,
});

export const RepoConsumerRow = Schema.Struct({
  repo: Schema.String,
  consumer: Schema.String,
  seen_at: Schema.Finite,
});

export const HealSessionRow = Schema.Struct({
  run_id: Schema.String,
  session: Schema.String,
  repo: Schema.String,
  at: Schema.Finite,
});

export const ShepherdSessionRow = Schema.Struct({
  pr: Schema.String,
  session: Schema.String,
  at: Schema.Finite,
});

export const PushSubscriptionRow = Schema.Struct({
  endpoint: Schema.String,
  p256dh: Schema.String,
  auth: Schema.String,
  client_name: Schema.String,
});

export const ReportDefinitionRow = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
});

/** A row that didn't decode, kept as it was read for the export. */
export interface Unreadable {
  readonly raw: Raw;
}

const pageSize = 500;

/** Whether the table exists in the legacy store. */
export const hasTable = Effect.fn("Legacy.hasTable")(function* (
  legacy: Legacy,
  table: string,
) {
  const rows = yield* legacy<{
    readonly name: string;
  }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${table}`.pipe(
    Effect.orDie,
  );

  return rows.length > 0;
});

/**
 * Every row of a table in row-id order, a page at a time. `onRow` gets the
 * decoded row and the raw one; a row that doesn't decode goes to `onBad`.
 * A table that isn't in the store has no rows.
 */
export const eachRow = <S extends Schema.Decoder<unknown>, E, R>(
  legacy: Legacy,
  table: string,
  schema: S,
  onRow: (row: S["Type"], raw: Raw) => Effect.Effect<void, E, R>,
  onBad: (bad: Unreadable) => Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    if (!(yield* hasTable(legacy, table))) return;

    const decode = Schema.decodeUnknownOption(schema);

    let after = -1;

    while (true) {
      const rows = yield* legacy<Raw>`
        SELECT rowid AS "__rowid", * FROM ${legacy(table)}
        WHERE rowid > ${after} ORDER BY rowid LIMIT ${pageSize}`.pipe(
        Effect.orDie,
      );

      const last = rows.at(-1);

      if (last === undefined) return;

      for (const { __rowid, ...raw } of rows) {
        const decoded = decode(raw);

        if (Option.isSome(decoded)) yield* onRow(decoded.value, raw);
        else yield* onBad({ raw });

        after = Predicate.isNumber(__rowid) ? __rowid : after;
      }
    }
  });

/** Parses JSON text, or none when it isn't JSON. */
export const parseJson = (value: string | null | undefined) => {
  if (value === null || value === undefined || value === "")
    return Option.none<Json>();

  return Option.liftThrowable((text: string): Json => JSON.parse(text))(value);
};
