/**
 * Unit tests for report configuration validation: invalid cron expressions,
 * empty prompts/sections, broken regexes and broken cross-section references
 * are rejected before reaching the store or worker.
 */
import { describe, expect, test } from "bun:test";
import * as Reports from "./Reports";

describe("reportProblems", () => {
  test("accepts a valid agent report with or without a cron schedule", () => {
    expect(
      Reports.reportProblems({
        kind: "agent",
        schedule: null,
        prompt: "Check open migrations",
        sections: [],
      }),
    ).toEqual([]);

    expect(
      Reports.reportProblems({
        kind: "agent",
        schedule: "0 9 * * 2",
        prompt: "Check open migrations",
        sections: [],
      }),
    ).toEqual([]);
  });

  test("rejects missing prompt on agent reports and bad cron", () => {
    expect(
      Reports.reportProblems({
        kind: "agent",
        schedule: "not a cron",
        prompt: "   ",
        sections: [],
      }),
    ).toEqual([
      'schedule "not a cron": invalid cron expression',
      "agent reports require a non-empty prompt",
    ]);
  });

  test("rejects empty sections, duplicate ids, bad regexes and dangling references", () => {
    expect(
      Reports.reportProblems({
        kind: "structured",
        schedule: null,
        prompt: null,
        sections: [],
      }),
    ).toEqual(["structured reports require at least one section"]);

    const problems = Reports.reportProblems({
      kind: "structured",
      schedule: null,
      prompt: null,
      sections: [
        {
          id: "scan",
          type: "code",
          title: "Scan",
          repository: "owner/repo",
          branch: "main",
          include: ["src/**/*.ts"],
          patterns: { bad: "[unclosed" },
          buckets: [{ id: "todo", label: "Todo", has: ["missing"] }],
        },
        {
          id: "scan",
          type: "github",
          title: "PRs",
          query: "repo:owner/repo is:pr",
          filesFor: "nope",
        },
        {
          id: "deps",
          type: "dependencies",
          title: "Deps",
          of: "nope",
          buckets: ["todo"],
          property: "hass",
          broadType: "HomeAssistant",
          contexts: { states: ["states"] },
        },
      ],
    });

    expect(
      problems.some((p) => p.includes('duplicate section id "scan"')),
    ).toBe(true);
    expect(problems.some((p) => p.includes("invalid regex"))).toBe(true);
    expect(problems.some((p) => p.includes('unknown pattern "missing"'))).toBe(
      true,
    );
    expect(
      problems.some((p) => p.includes('unknown code section "nope"')),
    ).toBe(true);
  });
});
