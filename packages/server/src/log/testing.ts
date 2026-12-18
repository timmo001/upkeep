/**
 * Layers for the Log's tests and Tear model: the real `layerSql` over S1's
 * in-memory store (the baseline's tables, as the server runs it), its test
 * config and a test clock.
 */
import { NewEntry, Read } from "@upkeep/api/log/Schema";
import { Service as Log } from "@upkeep/api/log/Service";
import { DateTime, Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import * as Config from "../store/Config.ts";
import * as Store from "../store/Store.ts";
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

export interface Options {
  readonly zone?: DateTime.TimeZone;
  /** Run the nightly roll-up fiber too; off by default so tests drive `rollUp` and `prune` themselves. */
  readonly housekeeping?: boolean;
  /** Where the test clock starts, set before the nightly fiber reads it. */
  readonly now?: number;
}

export const layer = (options: Options = {}) =>
  (options.housekeeping === true ? layerSql : layerSqlWithoutHousekeeping).pipe(
    Layer.provideMerge(Store.layerMemory),
    Layer.provideMerge(Config.layerTest({ zone: options.zone ?? utc })),
    Layer.provideMerge(
      Layer.effectDiscard(TestClock.setTime(options.now ?? 0)),
    ),
    Layer.provideMerge(TestClock.layer()),
  );

/**
 * The Log already in context, with each row appended through it also kept
 * in `entries`, in the order appended. Provide it to one service alone to
 * check that service's rows in order: the Log reads rows back by id, and ids
 * made in one millisecond don't keep their order.
 */
export const recording = (entries: Array<NewEntry>) =>
  Layer.effect(
    Log,
    Effect.gen(function* () {
      const log = yield* Log;

      return Log.of({
        ...log,
        append: (entry) =>
          log
            .append(entry)
            .pipe(Effect.tap(() => Effect.sync(() => entries.push(entry)))),
      });
    }),
  );
