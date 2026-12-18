/**
 * Test helpers for the Work service: its real `layerSql` over `:memory:` with
 * only its own tables, and a recording stand-in for the Log tag (S4's real
 * `layerSql` replaces it when the integrator merges). Used by the tests and
 * the Tear model only.
 */
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { LogEntryId } from "@upkeep/api/ids";
import type { Entry, NewEntry } from "@upkeep/api/log/Schema";
import { Service as Log } from "@upkeep/api/log/Service";
import { Context, DateTime, Effect, Layer, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { layerSql } from "./Sql.ts";
import { statements } from "./schema.ts";

/** What the stand-in Log was asked to append, in order. */
export class Journal extends Context.Service<
  Journal,
  { readonly entries: () => ReadonlyArray<NewEntry> }
>()("@upkeep/server/work/Journal") {}

const journal = Layer.effectContext(
  Effect.sync(() => {
    const entries: Array<NewEntry> = [];

    const append = (input: NewEntry) =>
      Effect.gen(function* () {
        entries.push(input);

        const { key: _key, at: _at, ...rest } = input;

        const entry: Entry = {
          ...rest,
          id: LogEntryId.make(`entry-${entries.length}`),
          at: yield* DateTime.now,
        };

        return entry;
      });

    const unused = Effect.die("The Work tests don't read the Log");

    return Context.make(
      Log,
      Log.of({
        append,
        read: () => unused,
        day: () => unused,
        rollUp: () => unused,
        keepRaw: () => unused,
        raw: () => unused,
        prune: () => unused,
        tail: () => Stream.empty,
        search: () => unused,
      }),
    ).pipe(Context.add(Journal, { entries: () => entries }));
  }),
);

/** An in-memory store holding the Work tables, foreign keys on as the real store has them. */
export const store = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`PRAGMA foreign_keys = ON`;

    for (const statement of statements) yield* sql.unsafe(statement);
  }),
).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

/** The real Work service over `store` and the recording Log, exposing the store and the journal too. */
export const layer = layerSql.pipe(
  Layer.provideMerge(Layer.merge(store, journal)),
);
