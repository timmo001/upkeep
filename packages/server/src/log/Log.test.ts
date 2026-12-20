/**
 * The Log over its real `layerSql` and an in-memory store, on a test clock:
 * what an append makes of its text, paging, roll-ups, retention, the tail and
 * search.
 */
import {
  AutomationId,
  CoordinatorId,
  type LogEntryId,
  RunId,
  WorkId,
} from "@upkeep/api/ids";
import {
  type Entry,
  type NewEntry,
  type Page,
  RawLogGone,
  ReportNotFound,
} from "@upkeep/api/log/Schema";
import { Service } from "@upkeep/api/log/Service";
import { Output } from "@upkeep/api/steps";
import { expect, test } from "bun:test";
import { DateTime, Effect, Fiber, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { layer, type Options } from "./testing.ts";

const general = CoordinatorId.make("general");
const upkeep = CoordinatorId.make("upkeep");

const entry = (text: string, extra: Partial<NewEntry> = {}): NewEntry => ({
  kind: "system",
  text,
  notable: false,
  level: "info",
  ...extra,
});

const notable = (text: string, extra: Partial<NewEntry> = {}): NewEntry =>
  entry(text, { notable: true, ...extra });

const day = 24 * 60 * 60 * 1000;
const start = Date.parse("2026-03-10T12:00:00Z");

const run = <A, E>(
  effect: Effect.Effect<A, E, Service | SqlClient.SqlClient>,
  options?: Options,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      yield* Effect.yieldNow;

      return yield* effect;
    }).pipe(Effect.provide(layer({ ...options, now: start })), Effect.scoped),
  );

test("text is made one line and cut to 240 characters", async () => {
  const entries = await run(
    Effect.gen(function* () {
      const log = yield* Service;

      return [
        yield* log.append(entry("  a\n\n  b\t\tc  ")),
        yield* log.append(entry("x".repeat(240))),
        yield* log.append(entry("y".repeat(241))),
      ];
    }),
  );

  expect(entries[0]?.text).toBe("a b c");
  expect(entries[1]?.text).toBe("x".repeat(240));
  expect(entries[2]?.text).toBe(`${"y".repeat(239)}…`);
  expect(Array.from(entries[2]?.text ?? "")).toHaveLength(240);
});

test("read pages newest first through next, without gaps or repeats", async () => {
  const { all, pages } = await run(
    Effect.gen(function* () {
      const log = yield* Service;
      const written: Array<Entry> = [];

      for (let i = 0; i < 7; i++) {
        written.push(yield* log.append(entry(`entry ${i}`)));
        yield* TestClock.adjust(1);
      }

      const pages: Array<Page> = [];
      let before: LogEntryId | undefined;

      for (;;) {
        const page: Page =
          before === undefined
            ? yield* log.read({ limit: 3 })
            : yield* log.read({ limit: 3, before });

        pages.push(page);

        if (page.next === undefined) break;

        before = page.next;
      }

      return { all: written, pages };
    }),
  );

  const texts = pages.flatMap((page) => page.entries.map((each) => each.text));

  expect(texts).toEqual(all.toReversed().map((each) => each.text));
  expect(pages.map((page) => page.entries.length)).toEqual([3, 3, 1]);
  expect(pages.at(-1)?.next).toBeUndefined();
  expect(pages[0]?.next).toBe(pages[0]?.entries.at(-1)?.id);
});

test("read filters by coordinator, work, run, kinds and notable, and clamps the limit", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;

      yield* log.append(notable("a", { coordinator: general, kind: "talk" }));
      yield* log.append(
        entry("b", { coordinator: upkeep, run: RunId.make("r1") }),
      );
      yield* log.append(
        notable("c", {
          coordinator: upkeep,
          kind: "run",
          run: RunId.make("r1"),
        }),
      );

      const texts = (input: Parameters<typeof log.read>[0]) =>
        log
          .read(input)
          .pipe(
            Effect.map((page) =>
              page.entries.map((each) => each.text).toSorted(),
            ),
          );

      expect(yield* texts({ limit: 10, coordinator: upkeep })).toEqual([
        "b",
        "c",
      ]);
      expect(
        yield* texts({ limit: 10, run: RunId.make("r1"), notableOnly: true }),
      ).toEqual(["c"]);
      expect(yield* texts({ limit: 10, kinds: ["talk", "run"] })).toEqual([
        "a",
        "c",
      ]);
      expect(yield* texts({ limit: 10, kinds: [] })).toEqual([]);
      expect(yield* texts({ limit: 0 })).toHaveLength(1);
      expect(yield* texts({ limit: 10_000 })).toHaveLength(3);
    }),
  );
});

test("rolling up today writes nothing, and a finished day rolls up once", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;
      const sql = yield* SqlClient.SqlClient;

      yield* log.append(entry("one"));
      yield* log.append(entry("two", { coordinator: general }));

      expect(yield* log.rollUp({ day: "2026-03-10" })).toEqual([]);
      expect(yield* sql`SELECT * FROM log_rollups`).toHaveLength(0);

      yield* TestClock.adjust(day);

      const rows = yield* log.rollUp({ day: "2026-03-10" });

      expect(rows).toEqual([
        { day: "2026-03-10", counts: { system: 1 }, text: "1 system event" },
        {
          day: "2026-03-10",
          coordinator: general,
          counts: { system: 1 },
          text: "1 system event",
        },
      ]);

      expect(yield* log.rollUp({ day: "2026-03-10" })).toEqual(rows);
      expect(
        yield* log.rollUp({ day: "2026-03-10", coordinator: general }),
      ).toEqual(rows.slice(1));
      expect(yield* log.day({ day: "2026-03-10" })).toEqual({
        day: "2026-03-10",
        rollups: rows,
        notable: [],
      });
    }),
  );
});

test("a roll-up counts runs by automation, largest first", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;

      const ci: Partial<NewEntry> = {
        kind: "run",
        automation: AutomationId.make("ci"),
      };

      const labels: Partial<NewEntry> = {
        kind: "run",
        automation: AutomationId.make("labels"),
      };

      for (let i = 0; i < 4; i++) yield* log.append(entry("ci ran", ci));

      yield* log.append(entry("labels ran", labels));
      yield* log.append(entry("labels ran", labels));
      yield* log.append(entry("checked", { kind: "check" }));
      yield* TestClock.adjust(day);

      const [row] = yield* log.rollUp({ day: "2026-03-10" });

      expect(row?.counts).toEqual({ "run:ci": 4, "run:labels": 2, check: 1 });
      expect(row?.text).toBe("4 runs of ci, 2 of labels, 1 check result");
    }),
  );
});

test("raw logs are kept until they expire, then gone", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;
      const runId = RunId.make("run-1");
      const until = DateTime.makeUnsafe(start + 7 * day);

      yield* log.keepRaw({ run: runId, text: "first", until });
      yield* log.keepRaw({ run: runId, text: "second", until });

      expect((yield* log.raw({ run: runId })).text).toBe("second");

      yield* TestClock.adjust(7 * day - 1);
      expect((yield* log.raw({ run: runId })).text).toBe("second");

      yield* TestClock.adjust(1);

      const gone = yield* log.raw({ run: runId }).pipe(Effect.flip);

      expect(gone).toBeInstanceOf(RawLogGone);
      expect(gone.run).toBe(runId);
      expect((yield* log.prune()).raw).toBe(1);
      expect(
        yield* log.raw({ run: RunId.make("never") }).pipe(Effect.flip),
      ).toBeInstanceOf(RawLogGone);
    }),
  );
});

const report = (id: string, markdown: string) =>
  Output.cases.Report.make({ id, title: `Report ${id}`, markdown });

test("a run's reports are kept by id, newest first, and each carries its sheet's link", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;

      const first = yield* log.append(
        entry("Daily summary done", {
          kind: "run",
          coordinator: upkeep,
          run: RunId.make("run_1"),
          data: { outputs: [report("daily-summary:1", "# One")] },
        }),
      );

      yield* TestClock.adjust(1000);

      yield* log.append(
        entry("Landing done", {
          kind: "run",
          data: {
            outputs: [
              report("landing:1", "# Two"),
              Output.cases.Work.make({ work: WorkId.make("w") }),
            ],
          },
        }),
      );

      yield* TestClock.adjust(1000);

      // The same id again replaces the report
      yield* log.append(
        entry("Daily summary done again", {
          kind: "run",
          coordinator: upkeep,
          data: { outputs: [report("daily-summary:1", "# One again")] },
        }),
      );

      const kept = (yield* log.reports({})).reports;

      expect(kept.map((each) => each.id)).toEqual([
        "daily-summary:1",
        "landing:1",
      ]);

      expect(kept.some((each) => "markdown" in each)).toBe(false);

      expect((yield* log.report({ id: "daily-summary:1" })).markdown).toBe(
        "# One again",
      );

      expect(
        (yield* log.reports({ coordinator: upkeep, limit: 1 })).reports.map(
          (each) => each.id,
        ),
      ).toEqual(["daily-summary:1"]);

      expect((yield* log.report({ id: "landing:1" })).title).toBe(
        "Report landing:1",
      );

      expect(
        yield* log.report({ id: "nothing" }).pipe(Effect.flip),
      ).toBeInstanceOf(ReportNotFound);

      expect(first.data).toMatchObject({
        outputs: [
          {
            id: "daily-summary:1",
            link: "/?sheet=report&id=daily-summary%3A1",
          },
        ],
      });

      // A system entry that happens to hold outputs isn't a run's
      yield* log.append(
        entry("Not a run", {
          data: { outputs: [report("system:1", "# No")] },
        }),
      );

      expect((yield* log.reports({})).reports).toHaveLength(2);
    }),
  );
});

test("reports page by offset and say how many there are in all", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;

      for (const index of [1, 2, 3, 4, 5]) {
        yield* log.append(
          entry(`Landing ${index}`, {
            kind: "run",
            data: { outputs: [report(`landing:${index}`, `# ${index}`)] },
          }),
        );

        yield* TestClock.adjust(1000);
      }

      const first = yield* log.reports({ limit: 2 });
      const second = yield* log.reports({ limit: 2, offset: 2 });
      const last = yield* log.reports({ limit: 2, offset: 4 });

      expect(first.total).toBe(5);
      expect(last.total).toBe(5);

      expect(
        [first, second, last].flatMap((page) =>
          page.reports.map((each) => each.id),
        ),
      ).toEqual([
        "landing:5",
        "landing:4",
        "landing:3",
        "landing:2",
        "landing:1",
      ]);
    }),
  );
});

test("a report's markdown is stored once, in log_reports: the run entry's data holds only its id, title and link", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;
      const sql = yield* SqlClient.SqlClient;

      const written = yield* log.append(
        entry("Landing done", {
          kind: "run",
          data: {
            outputs: [
              Output.cases.Report.make({
                id: "landing:1",
                title: "Landing",
                markdown: "# A long body",
              }),
            ],
          },
        }),
      );

      expect(written.data).toMatchObject({
        outputs: [
          {
            id: "landing:1",
            title: "Landing",
            markdown: "",
            link: "/?sheet=report&id=landing%3A1",
          },
        ],
      });

      const [stored] = yield* sql<{ readonly data: string }>`
        SELECT data FROM log_entries WHERE id = ${written.id}`;

      expect(stored?.data).not.toContain("A long body");
      expect((yield* log.report({ id: "landing:1" })).markdown).toBe(
        "# A long body",
      );
    }),
  );
});

test("prune drops a report once its day's roll-up goes, after a year, and keeps a newer one", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;

      const made = (id: string) =>
        log.append(
          entry(`Report ${id}`, {
            kind: "run",
            notable: true,
            data: {
              outputs: [
                Output.cases.Report.make({
                  id,
                  title: id,
                  markdown: `# ${id}`,
                }),
              ],
            },
          }),
        );

      yield* made("old:1");
      yield* TestClock.adjust(300 * day);
      yield* made("new:1");

      yield* TestClock.adjust(64 * day);
      yield* log.prune();

      expect((yield* log.reports({})).reports.map((each) => each.id)).toEqual([
        "new:1",
        "old:1",
      ]);

      yield* TestClock.adjust(2 * day);
      yield* log.prune();

      expect((yield* log.reports({})).reports.map((each) => each.id)).toEqual([
        "new:1",
      ]);
    }),
  );
});

test("prune keeps notable entries for good and drops non-notable ones after 7 days, rolled up first", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;

      yield* log.append(notable("kept"));
      yield* log.append(entry("rolled", { coordinator: general }));
      yield* log.append(entry("rolled too"));

      yield* TestClock.adjust(6 * day);
      expect(yield* log.prune()).toEqual({ entries: 0, rollups: 0, raw: 0 });

      yield* TestClock.adjust(1 * day + 1);

      expect(yield* log.prune()).toEqual({ entries: 2, rollups: 0, raw: 0 });
      expect(
        (yield* log.read({ limit: 10 })).entries.map((each) => each.text),
      ).toEqual(["kept"]);

      const rows = yield* log.rollUp({ day: "2026-03-10" });

      expect(rows.map((row) => row.coordinator)).toEqual([undefined, general]);

      yield* TestClock.adjust(400 * day);

      expect(yield* log.prune()).toEqual({ entries: 0, rollups: 2, raw: 0 });
      expect(yield* log.rollUp({ day: "2026-03-10" })).toEqual([]);
      expect(
        (yield* log.read({ limit: 10 })).entries.map((each) => each.text),
      ).toEqual(["kept"]);
    }),
  );
});

test("tail delivers only matching entries appended after it starts", async () => {
  const got = await run(
    Effect.gen(function* () {
      const log = yield* Service;

      yield* log.append(notable("before", { coordinator: upkeep }));

      const fiber = yield* log
        .tail({ limit: 1, coordinator: upkeep, notableOnly: true })
        .pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );

      yield* log.append(notable("elsewhere", { coordinator: general }));
      yield* log.append(entry("quiet", { coordinator: upkeep }));
      yield* log.append(notable("first", { coordinator: upkeep }));
      yield* log.append(notable("second", { coordinator: upkeep }));

      return yield* Fiber.join(fiber);
    }),
  );

  expect(got.map((each) => each.text)).toEqual(["first", "second"]);
});

test("a repeated key writes one entry and returns it again", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;

      const first = yield* log.append(
        entry("once", { key: "run-1:step:done" }),
      );

      yield* TestClock.adjust(5);

      const again = yield* log.append(
        entry("something else", { key: "run-1:step:done" }),
      );

      expect(again).toEqual(first);
      expect((yield* log.read({ limit: 10 })).entries).toEqual([first]);
    }),
  );
});

test("an entry with an at lands on that local day", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;
      const at = DateTime.makeUnsafe("2026-03-01T23:30:00Z");

      const imported = yield* log.append(notable("imported", { at }));

      expect(imported.at).toEqual(at);
      expect((yield* log.day({ day: "2026-03-01" })).notable).toEqual([
        imported,
      ]);
    }),
  );

  await run(
    Effect.gen(function* () {
      const log = yield* Service;
      const at = DateTime.makeUnsafe("2026-03-01T23:30:00Z");

      yield* log.append(notable("imported", { at }));

      expect((yield* log.day({ day: "2026-03-01" })).notable).toEqual([]);
      expect((yield* log.day({ day: "2026-03-02" })).notable).toHaveLength(1);
    }),
    { zone: DateTime.zoneMakeNamedUnsafe("Pacific/Auckland") },
  );
});

test("a day with nothing returns empty arrays, and its notable entries come oldest first", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;

      expect(yield* log.day({ day: "2020-01-01" })).toEqual({
        day: "2020-01-01",
        rollups: [],
        notable: [],
      });

      yield* log.append(notable("later"));
      yield* log.append(
        notable("earlier", { at: DateTime.makeUnsafe("2026-03-10T01:00:00Z") }),
      );

      expect(
        (yield* log.day({ day: "2026-03-10" })).notable.map(
          (each) => each.text,
        ),
      ).toEqual(["earlier", "later"]);
    }),
  );
});

test("search finds notable entries only, newest first, for one coordinator when asked", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;

      yield* log.append(
        notable("Wiki landed for the router", { coordinator: general }),
      );
      yield* TestClock.adjust(1);
      yield* log.append(notable("router notice", { coordinator: upkeep }));
      yield* log.append(entry("router quiet"));

      const texts = (input: {
        text: string;
        coordinator?: typeof upkeep;
        limit: number;
      }) =>
        log
          .search(input)
          .pipe(Effect.map((rows) => rows.map((row) => row.text)));

      expect(yield* texts({ text: "router", limit: 10 })).toEqual([
        "router notice",
        "Wiki landed for the router",
      ]);
      expect(
        yield* texts({ text: "router", coordinator: upkeep, limit: 10 }),
      ).toEqual(["router notice"]);
      expect(yield* texts({ text: "router", limit: 1 })).toHaveLength(1);
      expect(yield* texts({ text: "quiet", limit: 10 })).toEqual([]);
      expect(yield* texts({ text: 'AND "NEAR( -', limit: 10 })).toEqual([]);
      expect(yield* texts({ text: "   ", limit: 10 })).toEqual([]);
      expect(yield* texts({ text: "\0", limit: 10 })).toEqual([]);
      expect(yield* texts({ text: "rou\0ter", limit: 10 })).toEqual([]);
    }),
  );
});

test("the nightly fiber rolls up yesterday and prunes at 00:10 local time", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;

      yield* log.append(entry("ran"));
      yield* TestClock.adjust(12 * 60 * 60 * 1000 + 9 * 60 * 1000);

      expect(yield* log.day({ day: "2026-03-10" })).toMatchObject({
        rollups: [],
      });

      yield* TestClock.adjust(60 * 1000);

      expect((yield* log.day({ day: "2026-03-10" })).rollups).toHaveLength(1);
      expect((yield* log.read({ limit: 10 })).entries).toHaveLength(1);

      yield* TestClock.adjust(8 * day);

      expect((yield* log.read({ limit: 10 })).entries).toHaveLength(0);
      expect((yield* log.day({ day: "2026-03-10" })).rollups).toHaveLength(1);
    }),
    { housekeeping: true },
  );
});

test("a nightly failure is logged as an error and the fiber carries on", async () => {
  await run(
    Effect.gen(function* () {
      const log = yield* Service;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DROP TABLE log_rollups`;
      yield* TestClock.adjust(day);

      const failed = (yield* log.read({ limit: 10, kinds: ["system"] }))
        .entries;

      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ level: "error", notable: true });

      yield* TestClock.adjust(day);

      expect((yield* log.read({ limit: 10 })).entries).toHaveLength(2);
    }),
    { housekeeping: true },
  );
});
