/**
 * The report helpers: which reports a run entry's data carries, that each one
 * gets its sheet's link and nothing else changes, and which reach the Inbox.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { RepoSlug, Sha } from "../ids.ts";
import { Output } from "../steps.ts";
import { linkReports, reachesInbox, reportLink, reportsIn } from "./report.ts";

const report = (id: string) =>
  Output.cases.Report.make({
    id,
    title: `Title ${id}`,
    markdown: "# Hello",
  });

const push = Output.cases.Push.make({
  repo: RepoSlug.make("timmo001/upkeep"),
  branch: "main",
  sha: Sha.make("a".repeat(40)),
});

const outputs = gen.array(
  gen.constantFrom(
    report("a"),
    report("daily-summary:2026-12-20"),
    report("r/1 2"),
    push,
  ),
);

test("a report's link is its sheet, with the id escaped", () => {
  expect(reportLink("", "daily-summary:2026-12-20")).toBe(
    "/?sheet=report&id=daily-summary%3A2026-12-20",
  );

  expect(reportLink("https://upkeep.example/", "r/1 2")).toBe(
    "https://upkeep.example/?sheet=report&id=r%2F1%202",
  );
});

test("only the Daily summary and landing reports reach the Inbox", () => {
  expect(reachesInbox("daily-summary:2026-12-20")).toBe(true);
  expect(reachesInbox("landing:wiki")).toBe(true);
  expect(reachesInbox("review:a/b:main:abc")).toBe(false);
  expect(reachesInbox("release-due:a/b:1")).toBe(false);
});

propTest(
  "reportsIn finds exactly the reports, in order, whatever else is in the data",
  property(outputs, (list) => {
    expect(reportsIn({ result: "done", outputs: list })).toEqual(
      list.filter(Output.guards.Report),
    );
  }),
);

propTest(
  "linkReports links every report and changes nothing else",
  property(outputs, (list) => {
    expect(linkReports({ result: "done", outputs: list }, "")).toEqual({
      result: "done",
      outputs: list.map((each) =>
        Output.guards.Report(each)
          ? { ...each, link: reportLink("", each.id) }
          : each,
      ),
    });
  }),
);

test("data that isn't a run's outputs has no reports and comes back as it is", () => {
  expect(reportsIn(undefined)).toEqual([]);
  expect(reportsIn({ outputs: "x" })).toEqual([]);
  expect(reportsIn({ outputs: ["junk", null] })).toEqual([]);
  expect(linkReports({ result: "done" }, "")).toEqual({ result: "done" });
  expect(linkReports("text", "")).toBe("text");
});
