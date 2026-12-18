/**
 * Layers for the Log's tests and Tear model: the real `layerSql` over an
 * in-memory store (the baseline's tables, as the server runs it) and a test
 * clock. S1's store and config layers replace the two local ones here when it
 * merges.
 */
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { NewEntry, Read } from "@upkeep/api/log/Schema";
import { DateTime, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { baseline } from "../store/baseline.ts";
import { ServerConfig } from "../store/Config.ts";
import { layerSql, layerSqlWithoutHousekeeping } from "./Sql.ts";

export const utc = DateTime.zoneMakeNamedUnsafe("UTC");

const decodeNewEntry = Schema.decodeUnknownSync(NewEntry);
const decodeRead = Schema.decodeUnknownSync(Read);

/** A `Read` from plain fields, leaving out the unset ones and checking the rest. */
export const newRead = (
  fields: Readonly<Record<string, string | number | undefined>>,
): Read =>
  decodeRead(
    Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== undefined),
    ),
  );

/** A `NewEntry` from plain fields, leaving out the unset ones and checking the rest. */
export const newEntry = (
  fields: Readonly<Record<string, string | boolean | null | undefined>>,
): NewEntry =>
  decodeNewEntry(
    Object.fromEntries(
      Object.entries(fields).filter(
        ([, value]) => value !== undefined && value !== null,
      ),
    ),
  );

const store = Layer.effectDiscard(baseline).pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

const config = (zone: DateTime.TimeZone) =>
  Layer.succeed(ServerConfig, {
    stateDir: "",
    wikiDir: "",
    zone,
    hold: false,
  });

export interface Options {
  readonly zone?: DateTime.TimeZone;
  /** Run the nightly roll-up fiber too; off by default so tests drive `rollUp` and `prune` themselves. */
  readonly housekeeping?: boolean;
}

export const layer = (options: Options = {}) =>
  (options.housekeeping === true ? layerSql : layerSqlWithoutHousekeeping).pipe(
    Layer.provideMerge(store),
    Layer.provideMerge(config(options.zone ?? utc)),
    Layer.provideMerge(TestClock.layer()),
  );
