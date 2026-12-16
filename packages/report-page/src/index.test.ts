/** The report page is clean for the Inbox's attachment rules for every kind of report. */
import { expect, test } from "bun:test";
import { checkPage } from "@timmo001/groundwork-pages";
import { Reports } from "@upkeep/api";
import { renderReportHtml, reportFileName } from "./index";

const checkout = {
  repository: "example/app",
  branch: "main",
  commit: "abc1234",
};

const code: Reports.StructuredReportData["results"][number] = {
  type: "code",
  section: {
    id: "code",
    type: "code",
    title: "Legacy calls",
    description: "Files that still call the `old` API.",
    repository: "example/app",
    branch: "main",
    include: ["src/**"],
    patterns: { old: "old\\(" },
    buckets: [
      { id: "todo", label: "To do", tone: "bad", has: ["old"] },
      { id: "done", label: "Done", tone: "good", lacks: ["old"] },
    ],
    lists: [{ title: "Easy ones", bucket: "todo", max: { old: 2 } }],
  },
  checkout,
  files: [
    {
      path: "src/a.ts",
      bucket: "todo",
      group: "Core",
      allowed: false,
      metrics: { old: 1 },
      pullRequests: [12],
    },
    {
      path: "src/b.ts",
      bucket: "done",
      group: "Core",
      allowed: true,
      metrics: {},
      pullRequests: [],
    },
  ],
  counts: { todo: 1, done: 1 },
};

const structured: Reports.StructuredReportData = {
  version: 1,
  date: "2026-12-16",
  checkouts: [checkout],
  results: [
    code,
    {
      type: "github",
      section: {
        id: "prs",
        type: "github",
        title: "Pull requests",
        query: "is:pr",
      },
      items: [
        {
          kind: "pr",
          number: 12,
          title: "Drop old",
          url: "https://github.com/example/app/pull/12",
          repository: "example/app",
          author: "someone",
          state: "OPEN",
          draft: true,
          additions: 3,
          deletions: 1,
          updatedAt: "2026-12-15T10:00:00Z",
          files: ["src/a.ts"],
        },
      ],
      dropped: 2,
    },
    {
      type: "checks",
      section: {
        id: "checks",
        type: "checks",
        title: "Checks",
        repository: "example/app",
        branch: "main",
        checks: [
          {
            title: "Has lint",
            file: "package.json",
            pattern: "lint",
            expect: "match",
            finding: "No lint script",
            verdict: "Fix",
          },
        ],
      },
      checkout,
      checks: [
        {
          title: "Has lint",
          file: "package.json",
          finding: "No lint script",
          state: "active",
          verdict: "Fix",
          tone: "warn",
        },
      ],
    },
    {
      type: "dependencies",
      section: {
        id: "deps",
        type: "dependencies",
        title: "Dependencies",
        of: "code",
        buckets: ["todo"],
        property: "hass",
        broadType: "HomeAssistant",
        contexts: { hass: ["hassContext"] },
        notes: [{ id: "n", label: "A note", pattern: "x" }],
        prerequisites: [
          {
            title: "Narrow helpers",
            text: "Narrow the `helper` type.",
            blockers: ["helper"],
            bindings: [".hass"],
            category: "helper",
          },
        ],
        lists: [
          {
            title: "Ready",
            categories: ["ready"],
            grouped: true,
          },
        ],
      },
      checkout,
      files: [
        {
          path: "src/a.ts",
          group: "Core",
          category: "ready",
          reads: 1,
          contexts: ["hassContext"],
          uncovered: [],
          children: [],
          narrowable: ["helper"],
          broad: [],
          notes: ["n"],
          pullRequests: [12],
        },
      ],
      counts: { ready: 1 },
      blockers: [
        {
          kind: "helper",
          name: "helper",
          path: "src/h.ts",
          files: 1,
          sole: 1,
          soleGroups: [{ group: "Core", count: 1, of: 1 }],
        },
      ],
      bindings: { ".hass": 3 },
    },
  ],
  changes: {
    code: {
      counts: { todo: { before: 2, after: 1 } },
      added: [],
      removed: [],
      moved: [{ key: "src/a.ts", from: "done", to: "todo" }],
    },
  },
};

const base = {
  title: "Example report",
  description: null,
  date: "2026-12-16",
  summary: "One file moved.",
  summaryModel: "provider/model",
  markdown: "Headline",
};

test("a structured report renders as a page with no problems", () => {
  const html = renderReportHtml({ ...base, data: JSON.stringify(structured) });

  expect(html).toContain("Legacy calls");
  expect(html).toContain("Biggest blockers");
  expect(html).toContain("One file moved.");
  expect(checkPage(html)).toEqual({ errors: [], warnings: [] });
});

test("an agent report renders its Markdown as a page with no problems", () => {
  const html = renderReportHtml({
    ...base,
    data: null,
    markdown:
      "## Findings\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n<details><summary>More</summary>text</details>\n\n<script>alert(1)</script>",
  });

  expect(html).toContain("<table>");
  expect(html).toContain("<details>");
  expect(html).not.toContain("alert(1)");
  expect(checkPage(html)).toEqual({ errors: [], warnings: [] });
});

test("an export is named for its report and the date of its run", () => {
  expect(
    reportFileName("hass-removal", Date.UTC(2026, 11, 16, 9), "html"),
  ).toBe("hass-removal-2026-12-16.html");
});
