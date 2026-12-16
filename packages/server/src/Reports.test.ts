/**
 * Unit and Tear property tests for Upkeep's reports store and dynamic cron
 * scheduler: CRUD, run history, invalid configs, duplicate IDs and per-report
 * cron ticks.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { BunServices } from "@effect/platform-bun";
import { Catalogue, Reports } from "@upkeep/api";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { checkPage } from "@upkeep/report-page";
import { cronCache, queueReportRuns, reportExport } from "./Server";
import { Store } from "./Store";

const runStore = <A, E>(effect: Effect.Effect<A, E, Store>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Store.layerFile(":memory:")),
      Effect.provide(BunServices.layer),
    ),
  );

describe("ReportsStore", () => {
  test("creates, updates, records entries and deletes a report", async () => {
    await runStore(
      Effect.gen(function* () {
        const store = yield* Store;

        const created = yield* store.reports.create({
          id: "hass-removal",
          title: "[HA] Hass removal status",
          kind: "agent",
          prompt: "Count components still holding hass",
          repos: ["home-assistant/frontend"],
          schedule: "0 9 * * 2",
          inbox: {
            enabled: true,
            thread: "[HA] Hass removal report",
            project: null,
          },
        });

        expect(created.id).toBe("hass-removal");
        expect(created.enabled).toBe(true);
        expect(created.schedule).toBe("0 9 * * 2");

        const duplicate = yield* store.reports
          .create({
            id: "hass-removal",
            title: "Again",
            kind: "agent",
            prompt: "Duplicate",
          })
          .pipe(Effect.flip);

        expect(duplicate._tag).toBe("ReportExists");

        const updated = yield* store.reports.update("hass-removal", {
          schedule: null,
          title: "Hass removal",
        });

        expect(updated.schedule).toBeNull();
        expect(updated.title).toBe("Hass removal");

        const first = yield* store.reports.putEntry("hass-removal", {
          runId: "run-1",
          at: 1000,
          headline: "48 not started",
          summary: "Down 10 this week.",
          summaryModel: "claude",
          markdown: "# First run",
          data: null,
          snapshot: '{"at":"2026-12-16"}',
          inboxThread: "msg_1",
          inboxMessage: "msg_2",
        });

        const second = yield* store.reports.putEntry("hass-removal", {
          runId: "run-2",
          at: 2000,
          headline: "42 not started",
          summary: "Down 6 more.",
          summaryModel: "claude",
          markdown: "# Second run",
          data: '{"sections":[]}',
          snapshot: '{"at":"2026-12-17"}',
        });

        const list = yield* store.reports.list();

        expect(list).toHaveLength(1);
        expect(list[0]?.latest?.id).toBe(second.id);
        expect(list[0]?.runCount).toBe(2);

        const latestDetail = yield* store.reports.get("hass-removal");

        expect(latestDetail.entry?.id).toBe(second.id);
        expect(latestDetail.history.map((h) => h.id)).toEqual([
          second.id,
          first.id,
        ]);

        const olderDetail = yield* store.reports.get("hass-removal", first.id);

        expect(olderDetail.entry?.markdown).toBe("# First run");

        const ctx = yield* store.reports.context("hass-removal");

        expect(ctx.last?.id).toBe(second.id);
        expect(ctx.last?.snapshot).toBe('{"at":"2026-12-17"}');

        yield* store.reports.remove("hass-removal");
        expect(yield* store.reports.list()).toEqual([]);
      }),
    );
  });

  test("queueReportRuns queues due enabled reports once per cron tick", async () => {
    await runStore(
      Effect.gen(function* () {
        const store = yield* Store;
        const cronOf = cronCache();

        yield* store.reports.create({
          id: "due-report",
          title: "Due report",
          kind: "agent",
          prompt: "Check things",
          schedule: "*/5 * * * *",
        });

        yield* store.reports.create({
          id: "paused-report",
          title: "Paused report",
          kind: "agent",
          prompt: "Check things",
          schedule: "*/5 * * * *",
          enabled: false,
        });

        yield* store.reports.create({
          id: "manual-report",
          title: "Manual report",
          kind: "agent",
          prompt: "Check things",
          schedule: null,
        });

        yield* queueReportRuns(cronOf);

        const afterFirst = yield* store.runs({
          job: Catalogue.report.id,
          limit: 10,
        });

        expect(afterFirst).toHaveLength(1);
        expect(afterFirst[0]?.command).toEqual({
          kind: "report",
          reportId: "due-report",
        });

        // Running again within the same cron window queues nothing new
        yield* queueReportRuns(cronOf);

        const afterSecond = yield* store.runs({
          job: Catalogue.report.id,
          limit: 10,
        });

        expect(afterSecond).toHaveLength(1);
      }),
    );
  });

  propTest(
    "any agent report with valid cron and non-empty prompt passes validation",
    property(
      gen.int({ min: 0, max: 59 }),
      gen.int({ min: 0, max: 23 }),
      gen.stringOf(gen.constantFrom("a", "b", "c", "1", " "), {
        minLength: 1,
        maxLength: 20,
      }),
      (minute, hour, body) => {
        expect(
          Reports.reportProblems({
            kind: "agent",
            schedule: `${minute} ${hour} * * *`,
            prompt: `x${body}`,
            sections: [],
          }),
        ).toEqual([]);
      },
    ),
  );
});

describe("report export", () => {
  test("exports the latest or a chosen entry as a named HTML page and Markdown", async () => {
    await runStore(
      Effect.gen(function* () {
        const store = yield* Store;

        yield* store.reports.create({
          id: "weekly",
          title: "Weekly",
          kind: "agent",
          prompt: "Report",
        });

        const entry = (at: number, markdown: string) =>
          store.reports.putEntry("weekly", {
            runId: "run",
            at,
            headline: markdown,
            summary: null,
            summaryModel: null,
            markdown,
            data: null,
            snapshot: null,
          });

        const first = yield* entry(Date.UTC(2026, 11, 15), "First run");

        yield* entry(Date.UTC(2026, 11, 16), "Second run");

        const latest = yield* reportExport("weekly", undefined, "html");

        expect(latest.name).toBe("weekly-2026-12-16.html");
        expect(latest.body).toContain("Second run");
        expect(checkPage(latest.body)).toEqual({ errors: [], warnings: [] });

        const older = yield* reportExport("weekly", first.id, "md");

        expect(older).toEqual({
          body: "First run",
          name: "weekly-2026-12-15.md",
        });

        const missing = yield* reportExport("weekly", "nope", "md").pipe(
          Effect.flip,
        );

        expect(missing._tag).toBe("ReportNotFound");
      }),
    );
  });
});
