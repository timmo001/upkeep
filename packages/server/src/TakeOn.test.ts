import { expect, test } from "bun:test";
import type { Api } from "@upkeep/api";
import { catchUpOf, refusalOf } from "./TakeOn";

const context = {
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
} as const;

const chat = (
  session: Partial<NonNullable<Api.Chat["session"]>>,
  messages: Api.Chat["messages"],
): Api.Chat => ({
  session: {
    id: "ses_1",
    machine: "desktop",
    parentID: null,
    workerOf: null,
    taskId: null,
    taskTitle: null,
    title: "Map the watcher",
    agent: "explore",
    directory: "/repo",
    branch: null,
    projectID: null,
    project: null,
    state: "idle",
    stateSince: 1,
    archived: false,
    isCoordinator: false,
    modelName: null,
    createdAt: 1,
    updatedAt: 2,
    costUsd: null,
    messageCount: messages.length,
    context,
    ...session,
  },
  working: false,
  messages,
  sessions: [],
  projects: [],
});

const text = (role: "user" | "assistant", id: string, body: string) => ({
  id,
  role,
  time: 1,
  parts: [{ kind: "text" as const, id: `${id}:0`, text: body }],
});

test("a coordinator's own session and a missing one are refused", () => {
  expect(refusalOf(chat({ isCoordinator: true }, []))).toContain("coordinator");
  expect(
    refusalOf(Object.assign({}, chat({}, []), { session: null })),
  ).toContain("no such");
  expect(refusalOf(chat({}, []))).toBeNull();
});

test("the catch-up is compact: the latest requests, the last words and what it was doing", () => {
  const many = Array.from({ length: 10 }, (_, index) =>
    text("user", `u${index}`, `request ${index}`),
  );

  const up = catchUpOf(
    chat({}, [
      ...many,
      {
        id: "a1",
        role: "assistant",
        time: 2,
        parts: [
          { kind: "text", id: "a1:0", text: "Found it. ".repeat(400) },
          {
            kind: "tool",
            id: "t1",
            name: "read",
            status: "completed",
            summary: "Watch.ts",
            startedAt: 1,
          },
        ],
      },
    ]),
  );

  expect(up).toContain("Map the watcher (opencode on desktop), idle");
  expect(up).toContain("request 9");
  expect(up).toContain("request 7");
  expect(up).not.toContain("request 6");
  expect(up).toContain("Last doing: read: Watch.ts");
  expect(up.length).toBeLessThan(2500);
});

test("a blocked session says what it waits on, and a pane gives the end of its screen", () => {
  const blocked = catchUpOf(
    chat({ state: "blocked" }, [
      {
        id: "a1",
        role: "assistant",
        time: 1,
        parts: [
          {
            kind: "tool",
            id: "t1",
            name: "question",
            status: "running",
            summary: "Which branch?",
            startedAt: 1,
          },
        ],
      },
    ]),
  );

  expect(blocked).toContain("Waiting on: question: Which branch?");

  const pane = catchUpOf(
    chat({ kind: "claude", pane: "w1:p2", id: "pane:w1:p2" }, [
      text("assistant", "pane:w1:p2", "line 1\n\nline 2"),
    ]),
  );

  expect(pane).toContain("The end of its pane:\nline 1\nline 2");
});
