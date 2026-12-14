/**
 * Tests the client-side chat merge and streaming promotion helpers: unchanged
 * messages preserve object identity across reloads, and finished streamed
 * parts promote directly into the transcript without reloading.
 */
import { describe, expect, test } from "bun:test";
import type { Api } from "@upkeep/api";
import { mergeMessages, promotePartsToMessages } from "./chat-merge.ts";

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
