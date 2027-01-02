/**
 * The Checks service on its real `layerSql` over S1's `:memory:` store and
 * the real Log, with `TestClock`: start, finish and fresh; a repeated start
 * key makes one check; the first finish stands; changes arrive as checks
 * start and end; and the hourly sweep fails an abandoned check and prunes
 * old ones, keeping the newest per name. `entries` keeps, in order, the rows
 * Checks appended to the Log.
 */
import { expect, test } from "bun:test";
import { Freshness, Ran, StartCheck } from "@upkeep/api/checks/Schema";
import { Service } from "@upkeep/api/checks/Service";
import { CheckId, SessionId } from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import type { NewEntry } from "@upkeep/api/log/Schema";
import { Effect, Fiber, Layer, Schema, Stream, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { layerSqlWithoutHousekeeping as logLayer } from "../log/Sql.ts";
import { recording } from "../log/testing.ts";
import { layerMemory as settingsLayer } from "../settings/testing.ts";
import * as Config from "../store/Config.ts";
import * as Store from "../store/Store.ts";
import { layerSql } from "./Sql.ts";

const start = Date.parse("2026-12-18T12:00:00.000Z");
const hour = 60 * 60 * 1000;
const day = 24 * hour;

const sha = "0123456789abcdef0123456789abcdef01234567";

const decodeStart = Schema.decodeUnknownSync(StartCheck);
const session = Schema.decodeUnknownSync(SessionId)("ses_1");
const missingCheck = Schema.decodeUnknownSync(CheckId)("chk_missing");

const input = (
  key: string,
  overrides: Partial<{
    repo: string;
    name: string;
    speed: "fast" | "full";
    inputs: string;
    ran: Ran;
  }> = {},
) =>
  decodeStart({
    key,
    repo: "timmo001/upkeep",
    commit: sha,
    name: "mise run test",
    kind: "test",
    speed: "full",
    inputs: "lock-1",
    ran: Ran.cases.Session.make({ session }),
    ...overrides,
  });

/** The test clock, already at `start` before any service is built, so the hourly sweep isn't woken once per hour since 1970. */
const clock = Layer.effectDiscard(TestClock.setTime(start)).pipe(
  Layer.provideMerge(TestClock.layer()),
);

/** Only Checks sees the recording Log, so `entries` holds its rows alone. */
const run = <A, E>(
  entries: Array<NewEntry>,
  body: Effect.Effect<A, E, Service | SqlClient.SqlClient>,
) =>
  Effect.runPromise(
    body.pipe(
      Effect.provide(
        layerSql.pipe(
          Layer.provide(recording(entries)),
          Layer.provideMerge(logLayer),
          Layer.provideMerge(Store.layerMemory),
          Layer.provideMerge(Config.layerTest()),
          Layer.provideMerge(clock),
        ),
      ),
    ),
  );

test("a check starts running, finishes, and then answers fresh for its session", async () => {
  const entries: Array<NewEntry> = [];

  const result = await run(
    entries,
    Effect.gen(function* () {
      const checks = yield* Service;

      const started = yield* checks.start(input("k1"));

      const before = yield* checks.fresh({
        repo: started.repo,
        commit: started.commit,
        name: started.name,
        speed: "full",
        inputs: "lock-1",
        session,
      });

      yield* TestClock.adjust(1000);

      const finished = yield* checks.finish({
        check: started.id,
        passed: true,
        summary: "ok",
      });

      const afterEntries = entries.length;

      const withSession = yield* checks.fresh({
        repo: started.repo,
        commit: started.commit,
        name: started.name,
        speed: "full",
        inputs: "lock-1",
        session,
      });

      const withoutSession = yield* checks.fresh({
        repo: started.repo,
        commit: started.commit,
        name: started.name,
        speed: "full",
        inputs: "lock-1",
      });

      return {
        started,
        before,
        finished,
        afterEntries,
        withSession,
        withoutSession,
      };
    }),
  );

  expect(result.started.state).toBe("running");
  expect(result.started.summary).toBe("");
  expect(result.started.endedAt).toBeUndefined();
  expect(result.before).toEqual(
    Freshness.cases.Stale.make({ reason: "never-ran" }),
  );
  expect(result.finished.state).toBe("passed");
  expect(result.finished.summary).toBe("ok");
  expect(result.finished.endedAt).toBeDefined();
  expect(result.withSession._tag).toBe("Fresh");
  expect(result.withoutSession._tag).toBe("Fresh");

  expect(result.afterEntries).toBe(1);
  expect(entries.map((entry) => entry.text)).toEqual([
    "mise run test on timmo001/upkeep@0123456 passed",
    `Skipped mise run test: fresh from ${result.started.id}`,
  ]);
  expect(entries[0]).toMatchObject({ kind: "check", notable: true });
  expect(entries[1]).toMatchObject({ kind: "check", notable: false });
});

test("a failed fast check in a session is a non-notable row with its summary cut to 120 characters", async () => {
  const entries: Array<NewEntry> = [];

  await run(
    entries,
    Effect.gen(function* () {
      const checks = yield* Service;
      const started = yield* checks.start(input("k1", { speed: "fast" }));

      yield* checks.finish({
        check: started.id,
        passed: true,
        summary: "",
      });

      const failed = yield* checks.start(input("k2", { speed: "fast" }));

      yield* checks.finish({
        check: failed.id,
        passed: false,
        summary: "x".repeat(300),
      });
    }),
  );

  expect(entries[0]).toMatchObject({ notable: false });
  expect(entries[1]?.notable).toBe(true);
  expect(entries[1]?.text).toBe(
    `mise run test on timmo001/upkeep@0123456 failed: ${"x".repeat(120)}`,
  );
});

test("a repeated start key makes one check and one change", async () => {
  const entries: Array<NewEntry> = [];

  const result = await run(
    entries,
    Effect.gen(function* () {
      const checks = yield* Service;

      const seen = yield* checks
        .changes()
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

      yield* Effect.yieldNow;

      const first = yield* checks.start(input("same"));

      const again = yield* checks.start(
        input("same", { name: "mise run lint" }),
      );

      const finished = yield* checks.finish({
        check: first.id,
        passed: true,
        summary: "",
      });

      const changes = yield* Fiber.join(seen);
      const all = yield* checks.list({ limit: 50 });

      return { first, again, finished, changes, all };
    }),
  );

  expect(result.again).toEqual(result.first);
  expect(result.all).toHaveLength(1);

  expect(result.changes.map((check) => check.state)).toEqual([
    "running",
    "passed",
  ]);
});

test("the first finish stands, and an unknown check is not found", async () => {
  const entries: Array<NewEntry> = [];

  const result = await run(
    entries,
    Effect.gen(function* () {
      const checks = yield* Service;
      const started = yield* checks.start(input("k1"));

      const first = yield* checks.finish({
        check: started.id,
        passed: true,
        summary: "first",
      });

      const second = yield* checks.finish({
        check: started.id,
        passed: false,
        summary: "second",
      });

      const missing = yield* checks
        .finish({ check: missingCheck, passed: true, summary: "" })
        .pipe(Effect.flip);

      return { first, second, missing };
    }),
  );

  expect(result.second).toEqual(result.first);
  expect(result.second.state).toBe("passed");
  expect(result.missing._tag).toBe("CheckNotFound");
  expect(entries).toHaveLength(1);
});

test("list matches every filter, newest first, with its limit clamped", async () => {
  const entries: Array<NewEntry> = [];

  const result = await run(
    entries,
    Effect.gen(function* () {
      const checks = yield* Service;

      const a = yield* checks.start(input("a"));
      yield* TestClock.adjust(1000);
      const b = yield* checks.start(input("b", { repo: "timmo001/other" }));
      yield* TestClock.adjust(1000);
      const c = yield* checks.start(input("c"));

      yield* checks.finish({ check: a.id, passed: false, summary: "" });

      return {
        ids: { a: a.id, b: b.id, c: c.id },
        all: yield* checks.list({ limit: 200 }),
        upkeep: yield* checks.list({ repo: a.repo, limit: 200 }),
        failed: yield* checks.list({ states: ["failed"], limit: 200 }),
        runningUpkeep: yield* checks.list({
          repo: a.repo,
          states: ["running"],
          limit: 200,
        }),
        none: yield* checks.list({ states: [], limit: 200 }),
        zero: yield* checks.list({ limit: 0 }),
        huge: yield* checks.list({ limit: 5000 }),
      };
    }),
  );

  expect(result.all.map((check) => check.id)).toEqual([
    result.ids.c,
    result.ids.b,
    result.ids.a,
  ]);
  expect(result.upkeep.map((check) => check.id)).toEqual([
    result.ids.c,
    result.ids.a,
  ]);
  expect(result.failed.map((check) => check.id)).toEqual([result.ids.a]);
  expect(result.runningUpkeep.map((check) => check.id)).toEqual([result.ids.c]);
  expect(result.none).toEqual([]);
  expect(result.zero).toHaveLength(1);
  expect(result.huge).toHaveLength(3);
});

test("the hourly sweep fails an abandoned check", async () => {
  const entries: Array<NewEntry> = [];

  const result = await run(
    entries,
    Effect.gen(function* () {
      const checks = yield* Service;
      const stuck = yield* checks.start(input("stuck"));

      yield* TestClock.adjust(5 * hour);

      const stillRunning = yield* checks.list({
        states: ["running"],
        limit: 10,
      });

      yield* TestClock.adjust(2 * hour);
      const failed = yield* checks.list({ states: ["failed"], limit: 10 });

      return { stuck, stillRunning, failed };
    }),
  );

  expect(result.stillRunning).toHaveLength(1);
  expect(result.failed).toHaveLength(1);
  expect(result.failed[0]?.id).toBe(result.stuck.id);
  expect(result.failed[0]?.summary).toBe("Never reported back");
  expect(entries.at(-1)).toMatchObject({ kind: "check", notable: true });
});

test("the sweep prunes finished checks older than 30 days but keeps the newest per name", async () => {
  const entries: Array<NewEntry> = [];

  const result = await run(
    entries,
    Effect.gen(function* () {
      const checks = yield* Service;

      const oldTest = yield* checks.start(input("old-test"));
      yield* checks.finish({ check: oldTest.id, passed: true, summary: "" });
      yield* TestClock.adjust(hour);

      const newerTest = yield* checks.start(input("newer-test"));
      yield* checks.finish({ check: newerTest.id, passed: true, summary: "" });

      const lint = yield* checks.start(
        input("lint", { name: "mise run lint" }),
      );

      yield* checks.finish({ check: lint.id, passed: false, summary: "" });

      yield* TestClock.adjust(31 * day);

      const recent = yield* checks.start(
        input("recent", { name: "mise run build" }),
      );

      yield* TestClock.adjust(hour);

      return {
        ids: {
          oldTest: oldTest.id,
          newerTest: newerTest.id,
          lint: lint.id,
          recent: recent.id,
        },
        left: yield* checks.list({ limit: 200 }),
      };
    }),
  );

  expect(new Set(result.left.map((check) => check.id))).toEqual(
    new Set([result.ids.newerTest, result.ids.lint, result.ids.recent]),
  );
});

test("a save of what GitHub runs counts from the next question", async () => {
  const name = "mise run check";

  const answers = await Effect.runPromise(
    Effect.gen(function* () {
      const checks = yield* Service;
      const infra = yield* Infra.Service;

      const row = yield* checks.start(
        input("ci-1", {
          name: "ci:CI",
          inputs: sha,
          ran: Ran.cases.Ci.make({ url: "https://ci.test" }),
        }),
      );

      yield* checks.finish({ check: row.id, passed: true, summary: "success" });

      const ask = checks.fresh({
        repo: row.repo,
        commit: row.commit,
        name,
        speed: "full",
        inputs: "lock-1",
      });

      const before = yield* ask;
      const settings = yield* infra.settings();

      yield* infra.setSettings(
        Struct.assign(settings, { ciChecks: { [row.repo]: { CI: [name] } } }),
      );

      const listed = yield* ask;

      yield* infra.setSettings(Struct.assign(settings, { ciChecks: null }));

      return [before, listed, yield* ask];
    }).pipe(Effect.provide(layerSql.pipe(Layer.provideMerge(settingsLayer)))),
  );

  expect(answers.map((answer) => answer._tag)).toEqual([
    "Stale",
    "Fresh",
    "Stale",
  ]);
});
