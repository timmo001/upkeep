/**
 * Tests `chatMessages` and `toolSummary`: turning OpenCode's user and
 * assistant messages into structured chat turns with text, reasoning, tool
 * parts and user file attachments.
 */
import { describe, expect, test } from "bun:test";
import {
  chatMessages,
  projectLabelOf,
  standardSessionTitle,
  toolSummary,
} from "./Chat.ts";

describe("session titles", () => {
  test("derives project label or null for home directory", () => {
    expect(projectLabelOf("/home/user", "/home/user")).toBeNull();
    expect(projectLabelOf("/home/user/", "/home/user")).toBeNull();
    expect(projectLabelOf("/home/user/repos/upkeep", "/home/user")).toBe(
      "upkeep",
    );
  });

  test("generates standard deduplicated titles for coordinator and project sessions", () => {
    expect(standardSessionTitle(null, [])).toBe("Coordinator");
    expect(standardSessionTitle(null, ["Coordinator"])).toBe("Coordinator (2)");
    expect(standardSessionTitle("upkeep", [], "build")).toBe("upkeep");
    expect(standardSessionTitle("upkeep", ["upkeep"], "build")).toBe(
      "upkeep (2)",
    );
    expect(standardSessionTitle("upkeep", [], "coordinator")).toBe(
      "Coordinator · upkeep",
    );
  });
});

describe("toolSummary", () => {
  test("picks the first non-empty key in priority order", () => {
    expect(
      toolSummary("shell", {
        command: "git status",
        description: "Check working tree",
      }),
    ).toBe("Check working tree");

    expect(toolSummary("read", { path: "packages/server/src/Chat.ts" })).toBe(
      "packages/server/src/Chat.ts",
    );

    expect(
      toolSummary("grep", { pattern: "ChatMessage", path: "packages" }),
    ).toBe("packages");
  });

  test("summarises Code Mode execute metadata toolCalls with counts", () => {
    expect(
      toolSummary(
        "execute",
        { code: "await tools.git.status({})" },
        {
          toolCalls: [
            { tool: "git.status" },
            { tool: "gh.pr_list" },
            { tool: "gh.pr_list" },
          ],
        },
      ),
    ).toBe("git.status, gh.pr_list ×2");
  });
});

describe("chatMessages", () => {
  test("groups consecutive assistant steps with structured parts and keeps user attachments", () => {
    const turns = chatMessages([
      {
        type: "user",
        id: "u1",
        text: "",
        files: [
          {
            data: "iVBORw0KGgo=",
            mime: "image/png",
            name: "shot.png",
          },
        ],
        time: { created: 1000 },
      },
      {
        type: "assistant",
        id: "a1",
        time: { created: 2000 },
        content: [
          {
            type: "reasoning",
            text: "Checking the screenshot first.",
            time: { created: 2010, completed: 2400 },
          },
          {
            type: "tool",
            id: "t1",
            name: "read",
            state: {
              status: "completed",
              input: { path: "packages/api/src/Api.ts" },
              content: [{ type: "text", text: "export const protocol = 11;" }],
              metadata: {},
            },
            time: { created: 2500, ran: 2510, completed: 2600 },
          },
        ],
      },
      {
        type: "assistant",
        id: "a2",
        time: { created: 3000 },
        content: [{ type: "text", text: "Looks good, protocol is 11." }],
      },
    ]);

    expect(turns).toHaveLength(2);
    expect(turns[0]).toEqual({
      id: "u1",
      role: "user",
      time: 1000,
      parts: [],
      files: [
        {
          name: "shot.png",
          mime: "image/png",
          dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        },
      ],
    });
    expect(turns[1]).toEqual({
      id: "a1",
      role: "assistant",
      time: 2000,
      parts: [
        {
          kind: "reasoning",
          id: "a1:reasoning:0",
          text: "Checking the screenshot first.",
          startedAt: 2010,
          completedAt: 2400,
        },
        {
          kind: "tool",
          id: "t1",
          name: "read",
          status: "completed",
          summary: "packages/api/src/Api.ts",
          input: '{\n  "path": "packages/api/src/Api.ts"\n}',
          output: "export const protocol = 11;",
          startedAt: 2510,
          completedAt: 2600,
        },
        {
          kind: "text",
          id: "a2:text:0",
          text: "Looks good, protocol is 11.",
        },
      ],
    });
  });
});
