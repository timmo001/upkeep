/**
 * The manifest of a store: every table, its row count and size, the file's
 * hash and `PRAGMA integrity_check`. The cut takes the legacy store's before
 * anything moves and the new store's after the import (`manifest-post`), and
 * the ledger's counts are checked against the first. Read-only: it only
 * selects.
 */
import { createHash } from "node:crypto";
import { Effect, FileSystem, Stream } from "effect";
import { encodeValue } from "./export.ts";
import type { Legacy, Raw } from "./legacy.ts";

export interface TableCount {
  readonly table: string;
  readonly rows: number;
  /** The pages the table takes, when the store can say. */
  readonly bytes: number | null;
  /** Whether a row id can page it. */
  readonly rowid: boolean;
}

export interface Manifest {
  /** The file's SHA-256, or the rows' for a store with no file. */
  readonly hash: string;
  readonly bytes: number;
  /** `ok`, or what SQLite found. */
  readonly integrity: string;
  readonly tables: ReadonlyArray<TableCount>;
}

interface Master {
  readonly name: string;
  readonly sql: string | null;
}

/** The ordinary tables: not SQLite's own, not a full-text index nor its shadow tables. */
export const tablesOf = Effect.fn("Manifest.tablesOf")(function* (
  store: Legacy,
) {
  const all = yield* store<Master>`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`.pipe(
    Effect.orDie,
  );

  const virtual = all
    .filter((each) => /^CREATE VIRTUAL TABLE/i.test(each.sql ?? ""))
    .map((each) => each.name);

  return all.filter(
    (each) =>
      !virtual.includes(each.name) &&
      !virtual.some((name) => each.name.startsWith(`${name}_`)),
  );
});

const countOf = (store: Legacy, table: string) =>
  store<{ readonly n: number }>`SELECT count(*) AS n FROM ${store(table)}`.pipe(
    Effect.map((rows) => rows[0]?.n ?? 0),
    Effect.orDie,
  );

const bytesOf = (store: Legacy, table: string) =>
  store<{
    readonly bytes: number | null;
  }>`SELECT sum(pgsize) AS bytes FROM dbstat WHERE name = ${table}`.pipe(
    Effect.map((rows) => rows[0]?.bytes ?? null),
    Effect.orElseSucceed(() => null),
  );

/** What SQLite's integrity check says: `ok`, or its findings. */
export const integrityOf = (store: Legacy) =>
  store<Raw>`PRAGMA integrity_check`.pipe(
    Effect.map((rows) => {
      const findings = rows.flatMap((row) => Object.values(row).map(String));

      return findings.length === 1 && findings[0] === "ok"
        ? "ok"
        : findings.join("; ");
    }),
    Effect.orDie,
  );

/** The SHA-256 of a file, read as a stream. */
export const fileHash = Effect.fn("Manifest.fileHash")(function* (
  filename: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const hash = createHash("sha256");

  yield* fs.stream(filename).pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        hash.update(chunk);
      }),
    ),
    Effect.orDie,
  );

  return hash.digest("hex");
});

/** The SHA-256 of every row of every table, in table and row order: the same store gives the same hash, whatever its file did. */
export const contentHash = Effect.fn("Manifest.contentHash")(function* (
  store: Legacy,
) {
  const hash = createHash("sha256");

  for (const { name, sql } of yield* tablesOf(store)) {
    const ordered = !/WITHOUT ROWID/i.test(sql ?? "");

    const rows = yield* (
      ordered
        ? store<Raw>`SELECT * FROM ${store(name)} ORDER BY rowid`
        : store<Raw>`SELECT * FROM ${store(name)}`
    ).pipe(Effect.orDie);

    hash.update(JSON.stringify([name, rows], encodeValue));
  }

  return hash.digest("hex");
});

/**
 * The manifest of a store. `filename` names its file, hashed as bytes; leave
 * it out for a store with none, such as one in memory, and the hash is of its
 * rows.
 */
export const manifest = Effect.fn("Manifest.manifest")(function* (
  store: Legacy,
  filename?: string,
) {
  const fs = yield* FileSystem.FileSystem;

  const tables: Array<TableCount> = [];

  for (const { name, sql } of yield* tablesOf(store))
    tables.push({
      table: name,
      rows: yield* countOf(store, name),
      bytes: yield* bytesOf(store, name),
      rowid: !/WITHOUT ROWID/i.test(sql ?? ""),
    });

  const hash =
    filename === undefined
      ? yield* contentHash(store)
      : yield* fileHash(filename);

  const bytes =
    filename === undefined
      ? 0
      : Number((yield* fs.stat(filename).pipe(Effect.orDie)).size);

  return {
    hash,
    bytes,
    integrity: yield* integrityOf(store),
    tables,
  } satisfies Manifest;
});
