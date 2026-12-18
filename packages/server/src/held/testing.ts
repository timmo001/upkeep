/**
 * Layers for Held's tests and Tear model: its real `layerSql` over S1's
 * in-memory store, with the real Log and Work beside it. `harness` also
 * keeps, in order, the rows Held itself appended to the Log, since the Log
 * reads rows back by id and ids made in one millisecond don't keep their
 * order. `Pieces` are two pieces of work made through Work, one with an
 * Inbox thread.
 */
import { CoordinatorId, InboxThreadId, type WorkId } from "@upkeep/api/ids";
import type { NewEntry } from "@upkeep/api/log/Schema";
import * as Log from "@upkeep/api/log/Service";
import * as Work from "@upkeep/api/work/Service";
import { Context, Effect, Layer, Schema } from "effect";
import { layerSqlWithoutHousekeeping as logLayer } from "../log/Sql.ts";
import * as Config from "../store/Config.ts";
import * as Store from "../store/Store.ts";
import * as WorkSql from "../work/Sql.ts";
import { layerSql } from "./Sql.ts";

/** A value with its fields writable, to build up field by field. */
export type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export const workThread = Schema.decodeUnknownSync(InboxThreadId)("thr_work");

/** Two pieces of work made through Work: one linked to `workThread`, one not. */
export class Pieces extends Context.Service<
  Pieces,
  { readonly threaded: WorkId; readonly unthreaded: WorkId }
>()("@upkeep/server/held/testing/Pieces") {}

const pieces = Layer.effect(
  Pieces,
  Effect.gen(function* () {
    const work = yield* Work.Service;

    const make = (title: string) =>
      work.create({
        kind: "task",
        title,
        stages: [],
        coordinator: CoordinatorId.make("general"),
      });

    const threaded = yield* make("Threaded");
    const unthreaded = yield* make("Plain");

    yield* work.update({ work: threaded.id, patch: { thread: workThread } });

    return Pieces.of({ threaded: threaded.id, unthreaded: unthreaded.id });
  }),
);

/** The real Log, with each row appended through it also kept in `entries`. */
const recordingLog = (entries: Array<NewEntry>) =>
  Layer.effect(
    Log.Service,
    Effect.gen(function* () {
      const log = yield* Log.Service;

      return Log.Service.of({
        ...log,
        append: (entry) =>
          log
            .append(entry)
            .pipe(Effect.tap(() => Effect.sync(() => entries.push(entry)))),
      });
    }),
  );

/**
 * The real `layerSql` over S1's store and the real Log and Work. Only Held
 * sees the recording Log, so `entries` holds Held's rows and not Work's.
 */
export const layer = (entries: Array<NewEntry> = []) =>
  layerSql.pipe(
    Layer.provide(recordingLog(entries)),
    Layer.provideMerge(WorkSql.layerSql),
    Layer.provideMerge(logLayer),
    Layer.provideMerge(Store.layerMemory),
    Layer.provideMerge(Config.layerTest()),
  );

/** `layer` with the two `Pieces` of work made, for the tests. */
export const harness = (entries: Array<NewEntry>) =>
  pieces.pipe(Layer.provideMerge(layer(entries)));
