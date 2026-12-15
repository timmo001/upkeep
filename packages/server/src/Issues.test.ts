/**
 * Tests `Issues`'s pure helpers: search query chunking by length and owner,
 * task-to-issue link matching across short refs and full GitHub URLs, and
 * launch prompt / task title formatting.
 */
import type { Domain } from "@upkeep/api";
import { describe, expect, test } from "bun:test";
import {
  buildSearchQueries,
  formatLaunchPrompt,
  linkTasksToIssues,
  matchesIssueLink,
  reposOfOwner,
  type RawIssue,
  taskTitleForIssue,
} from "./Issues.ts";

describe("reposOfOwner", () => {
  const repos = ["me-owner/a", "Acme-Org/b", "acme-org/c"];

  test("defaults to the viewer's own repositories", () => {
    expect(reposOfOwner(repos, undefined, "Me-Owner")).toEqual(["me-owner/a"]);
  });

  test("picks another owner ignoring case, or every owner with *", () => {
    expect(reposOfOwner(repos, "acme-org", "me-owner")).toEqual([
      "Acme-Org/b",
      "acme-org/c",
    ]);
    expect(reposOfOwner(repos, "*", "me-owner")).toEqual(repos);
  });

  test("keeps everything while the login is unknown", () => {
    expect(reposOfOwner(repos, undefined, "")).toEqual(repos);
  });
});

describe("buildSearchQueries", () => {
  test("returns no queries for an empty list", () => {
    expect(buildSearchQueries([])).toEqual([]);
  });

  test("groups repos by owner and chunks within length and repo limits", () => {
    const queries = buildSearchQueries(
      [
        "home-assistant/core",
        "home-assistant/frontend",
        "timmo001/upkeep",
        "timmo001/groundwork",
        "timmo001/dotfiles",
        "timmo001/skills",
      ],
      { maxReposPerQuery: 2, maxQueryLength: 250 },
    );

    expect(queries).toEqual([
      "is:issue is:open sort:updated-desc repo:home-assistant/core repo:home-assistant/frontend",
      "is:issue is:open sort:updated-desc repo:timmo001/upkeep repo:timmo001/groundwork",
      "is:issue is:open sort:updated-desc repo:timmo001/dotfiles repo:timmo001/skills",
    ]);
  });

  test("splits chunks before exceeding maxQueryLength", () => {
    const queries = buildSearchQueries(
      [
        "timmo001/ha-card-feature-weather-forecast",
        "timmo001/ha-card-energy-breakdown",
        "timmo001/ha-dashboard-maintenance",
      ],
      { maxQueryLength: 130, maxReposPerQuery: 10 },
    );

    expect(queries).toHaveLength(2);
    expect(queries[0]?.length).toBeLessThanOrEqual(130);
    expect(queries[1]?.length).toBeLessThanOrEqual(130);
  });
});

describe("matchesIssueLink & linkTasksToIssues", () => {
  test("matches both short owner/repo#number refs and full GitHub issue URLs", () => {
    expect(
      matchesIssueLink(
        { kind: "issue", ref: "timmo001/upkeep#124", machine: null, at: 1000 },
        "timmo001/upkeep",
        124,
      ),
    ).toBe(true);

    expect(
      matchesIssueLink(
        {
          kind: "issue",
          ref: "https://github.com/Timmo001/Upkeep/issues/124#issuecomment-1",
          machine: null,
          at: 1000,
        },
        "timmo001/upkeep",
        124,
      ),
    ).toBe(true);

    expect(
      matchesIssueLink(
        { kind: "pull", ref: "timmo001/upkeep#124", machine: null, at: 1000 },
        "timmo001/upkeep",
        124,
      ),
    ).toBe(false);

    expect(
      matchesIssueLink(
        { kind: "issue", ref: "timmo001/upkeep#125", machine: null, at: 1000 },
        "timmo001/upkeep",
        124,
      ),
    ).toBe(false);
  });

  test("cross-references the most recently updated matching open task onto each issue", () => {
    const issues: ReadonlyArray<RawIssue> = [
      {
        repo: "timmo001/upkeep",
        number: 124,
        title: "Pick an issue",
        url: "https://github.com/timmo001/upkeep/issues/124",
        author: "timmo001",
        labels: [{ name: "enhancement", color: "a2eeef" }],
        updatedAt: 5000,
      },
      {
        repo: "timmo001/upkeep",
        number: 99,
        title: "Unlinked issue",
        url: "https://github.com/timmo001/upkeep/issues/99",
        author: "timmo001",
        labels: [],
        updatedAt: 4000,
      },
    ];

    const tasks: ReadonlyArray<Domain.Task> = [
      {
        id: "01OLD000000000000000000000",
        title: "Older task",
        state: "needs-you",
        summary: null,
        links: [
          {
            kind: "issue",
            ref: "timmo001/upkeep#124",
            machine: null,
            at: 1000,
          },
        ],
        createdAt: 1000,
        updatedAt: 1000,
        endedAt: null,
      },
      {
        id: "01NEW000000000000000000000",
        title: "timmo001/upkeep#124: Pick an issue",
        state: "working",
        summary: "Handed to the general agent",
        links: [
          {
            kind: "issue",
            ref: "https://github.com/timmo001/upkeep/issues/124",
            machine: null,
            at: 2000,
          },
        ],
        createdAt: 2000,
        updatedAt: 3000,
        endedAt: null,
      },
    ];

    const linked = linkTasksToIssues(issues, tasks);

    expect(linked[0]?.task).toEqual({
      id: "01NEW000000000000000000000",
      state: "working",
      title: "timmo001/upkeep#124: Pick an issue",
    });
    expect(linked[1]?.task).toBeNull();
  });
});

describe("formatLaunchPrompt & taskTitleForIssue", () => {
  test("clips long task titles cleanly", () => {
    const title = taskTitleForIssue("timmo001/upkeep", 124, "x".repeat(200));

    expect(title.startsWith("timmo001/upkeep#124: ")).toBe(true);
    expect(title.length).toBeLessThanOrEqual(140);
    expect(title.endsWith("…")).toBe(true);
  });

  test("includes issue ref, title, URL, task ID, worker guidance, and optional user ask", () => {
    const task: Domain.Task = {
      id: "01TASK00000000000000000000",
      title: "timmo001/upkeep#124: Pick an issue",
      state: "working",
      summary: "Handed to the general agent",
      links: [
        { kind: "issue", ref: "timmo001/upkeep#124", machine: null, at: 1000 },
      ],
      createdAt: 1000,
      updatedAt: 1000,
      endedAt: null,
    };

    const prompt = formatLaunchPrompt(
      {
        repo: "timmo001/upkeep",
        number: 124,
        title: "Pick an issue and launch it in the general agent",
        url: "https://github.com/timmo001/upkeep/issues/124",
        ask: "Start with the server endpoint first",
      },
      task,
    );

    expect(prompt).toContain("timmo001/upkeep#124");
    expect(prompt).toContain("https://github.com/timmo001/upkeep/issues/124");
    expect(prompt).toContain("Task: 01TASK00000000000000000000");
    expect(prompt).toContain("Guidance: Start with the server endpoint first");
    expect(prompt).toContain("worker_start");
    expect(prompt).toContain("task: 01TASK00000000000000000000");
  });
});
