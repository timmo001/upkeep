/**
 * Tests `buildSessionTreeOptions`: nesting coordinator-started workers under
 * their coordinator session and keeping each worker's own subagents under it.
 */
import { describe, expect, test } from "bun:test";
import type { Api } from "@upkeep/api";
import { buildSessionTreeOptions } from "./session-tree.ts";

const emptyContext: Api.SessionContext = {
  usedTokens: null,
  inputTokens: null,
  windowTokens: null,
  inputLimitTokens: null,
  percent: null,
  inputPercent: null,
  pressurePercent: null,
  limitingBudget: null,
  pressure: "unknown",
  reason: null,
};

const summary = (
  overrides: Partial<Api.ChatSessionSummary> & {
    readonly id: string;
    readonly title: string;
  },
): Api.ChatSessionSummary => ({
  parentID: null,
  workerOf: null,
  taskId: null,
  taskTitle: null,
  agent: null,
  directory: null,
  branch: null,
  projectID: null,
  project: null,
  state: overrides.working === true ? "working" : "idle",
  stateSince: 0,
  working: false,
  archived: false,
  isCoordinator: false,
  modelName: null,
  createdAt: 0,
  updatedAt: 0,
  costUsd: null,
  messageCount: null,
  context: emptyContext,
  ...overrides,
});

const stubAgo = () => "1m ago";

describe("buildSessionTreeOptions", () => {
  test("nests workers under their coordinator and subagents under their worker", () => {
    const options = buildSessionTreeOptions(
      [
        summary({
          id: "ses_coord",
          title: "Coordinator",
          agent: "coordinator",
          isCoordinator: true,
          updatedAt: 3000,
        }),
        summary({
          id: "ses_worker",
          workerOf: "ses_coord",
          taskTitle: "Coordinator epic",
          title: "upkeep: fix worker tree",
          project: "upkeep",
          directory: "/home/user/.herdr/worktrees/upkeep/upkeep-agent-worker-1",
          working: true,
          updatedAt: 2000,
        }),
        summary({
          id: "ses_sub",
          parentID: "ses_worker",
          title: "Explore chat",
          agent: "explore",
          project: "upkeep",
          updatedAt: 1000,
        }),
      ],
      stubAgo,
    );

    expect(options).toHaveLength(1);
    expect(options[0]?.value).toBe("ses_coord");
    expect(options[0]?.group).toBe("Coordinator");

    const worker = options[0]?.children?.[0];

    expect(worker?.value).toBe("ses_worker");
    expect(worker?.description).toBe("Worker · upkeep · 1m ago");
    expect(worker?.description).not.toContain("upkeep-agent-worker");
    expect(worker?.keywords).toContain("worker");
    expect(worker?.keywords).toContain("Coordinator epic");
    expect(worker?.chip).toBe("working");

    const subagent = worker?.children?.[0];

    expect(subagent?.value).toBe("ses_sub");
    expect(subagent?.description).toBe("explore · upkeep · 1m ago");
  });

  test("falls back to task title when a worker has no project and promotes orphaned workers to root", () => {
    const options = buildSessionTreeOptions(
      [
        summary({
          id: "ses_worker",
          workerOf: "ses_missing_coord",
          taskTitle: "Follow-up task",
          title: "Orphaned worker",
          updatedAt: 2000,
        }),
      ],
      stubAgo,
    );

    expect(options).toHaveLength(1);
    expect(options[0]?.value).toBe("ses_worker");
    expect(options[0]?.group).toBe("Sessions");
    expect(options[0]?.description).toBe("Worker · Follow-up task · 1m ago");
  });
});
