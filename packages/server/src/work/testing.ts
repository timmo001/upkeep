/**
 * Test helpers for the Work service: its real `layerSql` over S1's
 * `:memory:` store, with the real Log beside it (without its nightly fiber)
 * and S1's test config. Used by the tests and the Tear model only.
 */
import { Service as Log } from "@upkeep/api/log/Service";
import { Effect, Layer } from "effect";
import { layerSqlWithoutHousekeeping as logLayer } from "../log/Sql.ts";
import * as Config from "../store/Config.ts";
import * as Store from "../store/Store.ts";
import { layerSql } from "./Sql.ts";

/**
 * What the Work service wrote to the Log, without the ids and times the Log
 * gave the rows. The Log orders rows by id, and ids made in the same
 * millisecond (always, under a test clock) don't keep the order they were
 * made in, so callers compare these as a set.
 */
export const logged = Effect.gen(function* () {
  const log = yield* Log;
  const page = yield* log.read({ limit: 200 });

  return page.entries.map(({ id: _id, at: _at, ...entry }) => entry);
});

/** The real Work service over S1's in-memory store and the real Log, exposing both too. */
export const layer = layerSql.pipe(
  Layer.provideMerge(logLayer),
  Layer.provideMerge(Store.layerMemory),
  Layer.provideMerge(Config.layerTest()),
);
