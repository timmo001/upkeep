/**
 * Tests the client-side chat merge and streaming promotion helpers: unchanged
 * messages preserve object identity across reloads, and finished streamed
 * parts promote directly into the transcript without reloading.
 */
import { describe, expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { Api } from "@upkeep/api";
import {
  mergeChat,
  mergeMessages,
  promotePartsToMessages,
} from "./chat-merge.ts";

describe("mergeMessages", () => {
  test("preserves exact object identity for unchanged messages and array when identical", () => {
    const first: Api.ChatMessage = {
      id: "m1",
      role: "user",
      time: 1000,
      parts: [{ kind: "text", id: "m1:0", text: "Hello" }],
    };

    const second: Api.ChatMessage = {
      id: "m2",
      role: "assistant",
      time: 2000,
      parts: [
        {
          kind: "reasoning",
          id: "m2:r0",
          text: "Thinking",
          startedAt: 2000,
          completedAt: 2500,
        },
        { kind: "text", id: "m2:t1", text: "Hi there" },
      ],
    };

    const prev = [first, second];

    const identical = mergeMessages(prev, [
      {
        id: "m1",
        role: "user",
        time: 1000,
        parts: [{ kind: "text", id: "m1:0", text: "Hello" }],
      },
      {
        id: "m2",
        role: "assistant",
        time: 2000,
        parts: [
          {
            kind: "reasoning",
            id: "m2:r0",
            text: "Thinking",
            startedAt: 2000,
            completedAt: 2500,
          },
          { kind: "text", id: "m2:t1", text: "Hi there" },
        ],
      },
    ]);

    expect(identical).toBe(prev);

    const updated = mergeMessages(prev, [
      {
        id: "m1",
        role: "user",
        time: 1000,
        parts: [{ kind: "text", id: "m1:0", text: "Hello" }],
      },
      {
        id: "m2",
        role: "assistant",
        time: 2000,
        parts: [
          {
            kind: "reasoning",
            id: "m2:r0",
            text: "Thinking",
            startedAt: 2000,
            completedAt: 2500,
          },
          { kind: "text", id: "m2:t1", text: "Hi there, updated" },
        ],
      },
    ]);

    expect(updated).not.toBe(prev);
    expect(updated[0]).toBe(first);
    expect(updated[1]).not.toBe(second);
  });
});

describe("promotePartsToMessages", () => {
  test("appends to the last assistant turn while keeping earlier turns identical", () => {
    const user: Api.ChatMessage = {
      id: "u1",
      role: "user",
      time: 1000,
      parts: [{ kind: "text", id: "u1:0", text: "Run checks" }],
    };

    const assistant: Api.ChatMessage = {
      id: "a1",
      role: "assistant",
      time: 2000,
      parts: [{ kind: "text", id: "a1:0", text: "Starting" }],
    };

    const next = promotePartsToMessages(
      [user, assistant],
      [{ kind: "text", id: "a1:1", text: "Done" }],
      "a2",
      3000,
    );

    expect(next).toHaveLength(2);
    expect(next[0]).toBe(user);
    expect(next[1]?.parts).toHaveLength(2);
    expect(next[1]?.parts[1]).toEqual({
      kind: "text",
      id: "a1:1",
      text: "Done",
    });
  });

  test("starts a new assistant turn when the last message is from the user", () => {
    const user: Api.ChatMessage = {
      id: "u1",
      role: "user",
      time: 1000,
      parts: [{ kind: "text", id: "u1:0", text: "Hello" }],
    };

    const next = promotePartsToMessages(
      [user],
      [{ kind: "text", id: "a1:0", text: "Reply" }],
      "a1",
      2000,
    );

    expect(next).toHaveLength(2);
    expect(next[0]).toBe(user);
    expect(next[1]).toEqual({
      id: "a1",
      role: "assistant",
      time: 2000,
      parts: [{ kind: "text", id: "a1:0", text: "Reply" }],
    });
  });
});

describe("mergeChat metadata identity (tear property)", () => {
  const makeSession = (
    pct: number,
    costUsd: number | null,
    messageCount: number,
    branch: string | null,
  ): NonNullable<Api.Chat["session"]> => ({
    id: "ses_1",
    parentID: null,
    workerOf: null,
    taskId: null,
    taskTitle: null,
    title: "Coordinator",
    agent: "coordinator",
    directory: "/repo",
    branch,
    projectID: "p1",
    project: "upkeep",
    state: "idle",
    stateSince: 1000,
    archived: false,
    isCoordinator: true,
    model: { providerID: "stub", id: "test-model" },
    modelName: "Test Model",
    createdAt: 1000,
    updatedAt: 2000,
    costUsd,
    messageCount,
    context: {
      usedTokens: pct * 1000,
      inputTokens: pct * 800,
      windowTokens: 100_000,
      inputLimitTokens: null,
      percent: pct,
      inputPercent: null,
      pressurePercent: pct,
      limitingBudget: "context",
      pressure:
        pct >= 100 ? "at-limit" : pct >= 70 ? "review" : "below-threshold",
      reason: null,
    },
  });

  propTest(
    "preserves transcript identity on metadata updates and session identity when metadata is unchanged",
    property(
      gen.int({ min: 1, max: 110 }),
      gen.int({ min: 1, max: 110 }),
      gen.int({ min: 1, max: 20 }),
      gen.int({ min: 1, max: 20 }),
      gen.option(gen.constantFrom("main", "feat/meta")),
      (pctA, pctB, countA, countB, branch) => {
        const sA = makeSession(pctA, 0.12, countA, branch ?? null);
        const sB = makeSession(pctB, 0.12, countB, branch ?? null);

        const prev: Api.Chat = {
          session: sA,
          working: false,
          messages: [
            {
              id: "u1",
              role: "user",
              time: 1000,
              parts: [{ kind: "text", id: "u1:0", text: "Hi" }],
            },
          ],
          sessions: [{ ...sA, working: false }],
          projects: [],
        };

        const next: Api.Chat = {
          session: sB,
          working: false,
          messages: [
            {
              id: "u1",
              role: "user",
              time: 1000,
              parts: [{ kind: "text", id: "u1:0", text: "Hi" }],
            },
          ],
          sessions: [{ ...sB, working: false }],
          projects: [],
        };

        const merged = mergeChat(prev, next);

        expect(merged.messages).toBe(prev.messages);

        if (pctA === pctB && countA === countB) {
          expect(merged).toBe(prev);
          expect(merged.session).toBe(prev.session);
          expect(merged.sessions).toBe(prev.sessions);
        } else {
          expect(merged.session).not.toBe(prev.session);
          expect(merged.sessions).not.toBe(prev.sessions);
        }
      },
    ),
  );
});
