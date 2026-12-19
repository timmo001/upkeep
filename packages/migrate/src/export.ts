/**
 * The export: everything the import drops, kept as JSON Lines per legacy
 * table so nothing is lost with the old store. The three secret columns (a
 * token's hash, a pairing's token and the push private key) are never in it,
 * nor are the push subscription's keys, and every line is grepped for each
 * secret value in the store before it is written: a leak fails the import
 * rather than going to disk. The files are made again on every run.
 */
import { Data, Effect, FileSystem, Predicate, Stream } from "effect";
import type { Cell, Legacy, Raw } from "./legacy.ts";
import { hasTable } from "./legacy.ts";

/** The columns that hold a secret, by table, left out of every export. */
export const secretColumns = new Map<string, ReadonlyArray<string>>([
  ["tokens", ["token_hash"]],
  ["inbox_pairings", ["token"]],
  ["push_vapid", ["private_key"]],
  ["push_subscriptions", ["p256dh", "auth"]],
]);

/** A secret too short to look for would match anything. */
const shortest = 8;

/** The row without its secret columns. */
export const redact = (table: string, raw: Raw): Raw => {
  const left = secretColumns.get(table);

  return left === undefined
    ? raw
    : Object.fromEntries(
        Object.entries(raw).filter(([key]) => !left.includes(key)),
      );
};

/** Every secret value in the legacy store, for the leak check. */
export const readSecrets = Effect.fn("Export.readSecrets")(function* (
  legacy: Legacy,
) {
  const found = new Set<string>();

  for (const [table, columns] of secretColumns) {
    if (!(yield* hasTable(legacy, table))) continue;

    const rows = yield* legacy<Raw>`SELECT * FROM ${legacy(table)}`.pipe(
      Effect.orDie,
    );

    for (const row of rows)
      for (const column of columns) {
        const value = row[column];

        if (Predicate.isString(value) && value.length >= shortest)
          found.add(value);
      }
  }

  return [...found];
});

/** A line of an export, or text bound for the Log, held a secret. The secret isn't in the message. */
export class LeakedSecret extends Data.TaggedError("LeakedSecret")<{
  readonly where: string;
}> {
  override get message() {
    return `A secret value reached ${this.where}; the import stops rather than write it`;
  }
}

/** Whether the text holds any of the secrets. */
export const leaks = (text: string, secrets: ReadonlyArray<string>) =>
  secrets.some((secret) => text.includes(secret));

/** The text with every secret replaced, for what must be kept as text. */
export const scrub = (text: string, secrets: ReadonlyArray<string>) =>
  secrets.reduce((kept, secret) => kept.replaceAll(secret, "[secret]"), text);

/** What a line of the export can hold: a cell, or lists and records of them. */
export type Exportable =
  Cell | ReadonlyArray<Exportable> | { readonly [key: string]: Exportable };

export const encodeValue = (_key: string, value: Exportable): Exportable =>
  value instanceof Uint8Array
    ? { blob: Buffer.from(value).toString("base64") }
    : Predicate.isBigInt(value)
      ? value.toString()
      : value;

/** Where a line goes and how many lines have gone there. */
export interface Sink {
  /** Adds a line to `<name>.jsonl`, after checking it for secrets. */
  readonly write: (
    name: string,
    record: Exportable,
  ) => Effect.Effect<void, LeakedSecret>;
  /** Writes what's buffered. */
  readonly flush: Effect.Effect<void>;
}

const batch = 1000;

/**
 * A sink over `dir`, which is made if it's missing. The `<table>.jsonl` of
 * each table named is removed first, so a rerun's export is its own.
 */
export const openSink = Effect.fn("Export.openSink")(function* (
  dir: string,
  tables: ReadonlyArray<string>,
  secrets: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);

  for (const table of tables)
    yield* fs
      .remove(`${dir}/${table}.jsonl`, { force: true })
      .pipe(Effect.orDie);

  const buffers = new Map<string, Array<string>>();
  const started = new Set<string>();

  const flushOne = (name: string, lines: Array<string>) =>
    Effect.gen(function* () {
      if (lines.length === 0) return;

      const append = started.has(name);

      started.add(name);
      yield* fs.writeFileString(
        `${dir}/${name}.jsonl`,
        `${lines.join("\n")}\n`,
        {
          flag: append ? "a" : "w",
        },
      );
      lines.length = 0;
    }).pipe(Effect.orDie);

  // Suspended, so each flush reads the buffers as they are then: built
  // eagerly, it would see the empty map the sink opened with and write nothing
  const flush = Effect.suspend(() =>
    Effect.forEach(
      [...buffers.entries()],
      ([name, lines]) => flushOne(name, lines),
      { discard: true },
    ),
  );

  const write = Effect.fn("Export.write")(function* (
    name: string,
    record: Exportable,
  ) {
    const line = JSON.stringify(record, encodeValue);

    if (leaks(line, secrets))
      return yield* new LeakedSecret({ where: `${name}.jsonl` });

    const lines = buffers.get(name) ?? [];

    buffers.set(name, lines);
    lines.push(line);

    if (lines.length >= batch) yield* flushOne(name, lines);
  });

  return { write, flush } satisfies Sink;
});

/**
 * Greps every file in the export for each secret, once it's written; the
 * files that held one. Each is read as a stream, so an export of millions of
 * lines never sits in memory whole, and the tail of each chunk, one shorter
 * than the longest secret, is carried into the next, so a secret split
 * across two chunks is still found. Anything that isn't a file is skipped.
 */
export const grepExport = Effect.fn("Export.grepExport")(function* (
  dir: string,
  secrets: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(dir).pipe(Effect.orDie))) return [];

  const names = yield* fs.readDirectory(dir).pipe(Effect.orDie);
  const overlap = Math.max(0, ...secrets.map((secret) => secret.length - 1));
  const found: Array<string> = [];

  for (const name of names) {
    const path = `${dir}/${name}`;
    const info = yield* fs.stat(path).pipe(Effect.orDie);

    if (info.type !== "File") continue;

    const held = yield* fs.stream(path).pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => ({ tail: "", held: false }),
        (state, chunk) => {
          if (state.held) return state;

          const window = state.tail + chunk;

          return {
            tail: overlap === 0 ? "" : window.slice(-overlap),
            held: leaks(window, secrets),
          };
        },
      ),
      Effect.orDie,
    );

    if (held.held) found.push(name);
  }

  return found;
});
