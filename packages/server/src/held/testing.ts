/**
 * Layers for Held's tests and Tear model: its real `layerSql` over S1's
 * in-memory store, with the real Log and Work beside it. `harness` also
 * keeps, in order, the rows Held itself appended to the Log (the Log's
 * `recording`). `Pieces` are two pieces of work made through Work, one with
 * an Inbox thread.
 */
import * as Held from "@upkeep/api/held/Service";
import {
  CoordinatorId,
  InboxThreadId,
  MachineId,
  SessionId,
  type WorkId,
} from "@upkeep/api/ids";
import type { NewEntry } from "@upkeep/api/log/Schema";
import * as Work from "@upkeep/api/work/Service";
import { Context, Effect, Layer, Schema } from "effect";
import { layerSqlWithoutHousekeeping as logLayer } from "../log/Sql.ts";
import { recording } from "../log/testing.ts";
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

/**
 * Held's store and everything under it, without `layerSql`, so a test can
 * build that twice over one store, as a restarted server does.
 */
export const beneath = (config: Parameters<typeof Config.layerTest>[0] = {}) =>
  WorkSql.layerSql.pipe(
    Layer.provideMerge(logLayer),
    Layer.provideMerge(Store.layerMemory),
    Layer.provideMerge(Config.layerTest(config)),
  );

/**
 * The real `layerSql` over S1's store and the real Log and Work. Only Held
 * sees the recording Log, so `entries` holds Held's rows and not Work's.
 */
export const layer = (
  entries: Array<NewEntry> = [],
  config: Parameters<typeof Config.layerTest>[0] = {},
) =>
  layerSql.pipe(
    Layer.provide(recording(entries)),
    Layer.provideMerge(beneath(config)),
  );

/**
 * Puts a request on record as a session's worker does before it holds it, so
 * its card may be asked of a coordinator. Gives the card's key.
 */
export const onRecord = (session: string, request: string) =>
  Held.Service.use((held) =>
    held
      .asked({
        session: SessionId.make(session),
        request,
        machine: MachineId.make("box"),
        action: "shell",
        resources: ["git push"],
      })
      .pipe(Effect.as(`permission:${session}:${request}`)),
  );

/** `layer` with the two `Pieces` of work made, for the tests. */
export const harness = (entries: Array<NewEntry>) =>
  pieces.pipe(Layer.provideMerge(layer(entries)));
