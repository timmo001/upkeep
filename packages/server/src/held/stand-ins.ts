/**
 * Stand-ins for what Held sits beside, shared by its tests and its Tear
 * model: Log is a list of what was appended, Work knows two pieces of work
 * (one with an Inbox thread) and nothing else. The store is real: the held
 * table over SQLite in memory. When the real Log and Work layers are merged,
 * `harness` is where they replace these.
 */
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { defaultFlow, WorkNotFound } from "@upkeep/api/work/Schema";
import type { Work as WorkRecord } from "@upkeep/api/work/Schema";
import * as Work from "@upkeep/api/work/Service";
import * as Log from "@upkeep/api/log/Service";
import type { NewEntry } from "@upkeep/api/log/Schema";
import {
  CoordinatorId,
  InboxThreadId,
  LogEntryId,
  WorkId,
} from "@upkeep/api/ids";
import { DateTime, Effect, Layer, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { layerSql } from "./Sql.ts";
import { statements } from "./schema.ts";

const coordinator = Schema.decodeUnknownSync(CoordinatorId);
const thread = Schema.decodeUnknownSync(InboxThreadId);
const entryId = Schema.decodeUnknownSync(LogEntryId);

const unused = () => Effect.die("unused by Held");

export const threaded = Schema.decodeUnknownSync(WorkId)("work_threaded");
export const unthreaded = Schema.decodeUnknownSync(WorkId)("work_plain");

/** A value with its fields writable, to build up field by field. */
export type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const piece = (id: WorkId): WorkRecord => {
  const found: Mutable<WorkRecord> = {
    id,
    kind: "task",
    title: "A piece of work",
    body: "",
    stages: [],
    state: "todo",
    stale: false,
    coordinator: coordinator("general"),
    repos: [],
    flow: defaultFlow,
    links: [],
    createdAt: DateTime.makeUnsafe(0),
    updatedAt: DateTime.makeUnsafe(0),
  };

  if (id === threaded) found.thread = thread("thr_work");

  return found;
};

const workService = Work.Service.of({
  projects: unused,
  createProject: unused,
  goals: unused,
  createGoal: unused,
  get: ({ work }) =>
    work === threaded || work === unthreaded
      ? Effect.succeed(piece(work))
      : Effect.fail(new WorkNotFound({ work })),
  list: unused,
  create: unused,
  update: unused,
  advance: unused,
  link: unused,
  unlink: unused,
  fanOut: unused,
  workOn: unused,
  release: unused,
  claims: unused,
  ownerOf: unused,
  claimForRun: unused,
  search: unused,
  changes: () => Stream.empty,
});

const logService = (entries: Array<NewEntry>) =>
  Log.Service.of({
    append: ({ key: _key, at: _at, ...entry }) =>
      Effect.sync(() => {
        entries.push({ ...entry });

        return {
          ...entry,
          id: entryId(`log_${entries.length}`),
          at: DateTime.makeUnsafe(0),
        };
      }),
    read: unused,
    day: unused,
    rollUp: unused,
    keepRaw: unused,
    raw: unused,
    prune: unused,
    tail: () => Stream.empty,
    search: unused,
  });

const tables = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    for (const statement of statements) yield* sql.unsafe(statement);
  }),
).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

/** The real `layerSql` over a fresh store, appending to `entries`. */
export const harness = (entries: Array<NewEntry>) =>
  layerSql.pipe(
    Layer.provide(
      Layer.mergeAll(
        tables,
        Layer.succeed(Log.Service, logService(entries)),
        Layer.succeed(Work.Service, workService),
      ),
    ),
  );
