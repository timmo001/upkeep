/**
 * Tests `chatMessages` and `toolSummary`: turning OpenCode's user and
 * assistant messages into structured chat turns with text, reasoning, tool
 * parts and user file attachments; `archiveEach`, archiving each session
 * asked for once and reporting the ones that failed; and `archiveTree`,
 * archiving a session with every subagent under it.
 */
import { describe, expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Api, type Domain } from "@upkeep/api";
import { Effect, Option } from "effect";
import {
  archiveEach,
  archiveTree,
  chatMessages,
  computeSessionContext,
  formatProviderName,
  frameOf,
  projectLabelOf,
  rankChatModels,
  standardSessionTitle,
  toolSummary,
  workerLinksOf,
} from "./Chat.ts";

describe("session titles", () => {
  test("derives project label or null for home directory", () => {
    expect(projectLabelOf("/home/user", "/home/user")).toBeNull();
    expect(projectLabelOf("/home/user/", "/home/user")).toBeNull();
    expect(projectLabelOf("/home/user/repos/upkeep", "/home/user")).toBe(
      "upkeep",
    );
    expect(
      projectLabelOf(
        "/home/user/.herdr/worktrees/upkeep/upkeep-agent-worker-ceafb22e",
        "/home/user",
      ),
    ).toBe("upkeep");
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

describe("workerLinksOf", () => {
  const task = (id: string, title: string, sessions: ReadonlyArray<string>) =>
    ({
      id,
      title,
      state: "working",
      summary: null,
      links: sessions.map((ref, index) => ({
        kind: "session" as const,
        ref,
        machine: null,
        at: 1000 + index,
      })),
      createdAt: 1000,
      updatedAt: 2000,
      endedAt: null,
    }) satisfies Domain.Task;

  test("maps top-level worker sessions to their task's coordinator and leaves subagents alone", () => {
    const links = workerLinksOf(
      [
        task("t1", "Coordinator epic", [
          "ses_coord",
          "ses_worker_1",
          "ses_worker_2",
          "ses_subagent",
        ]),
        task("t2", "Task without coordinator", ["ses_other_1", "ses_other_2"]),
      ],
      [
        { id: "ses_coord", agent: "coordinator", parentID: null },
        { id: "ses_worker_1", parentID: null },
        { id: "ses_worker_2", parentID: null },
        { id: "ses_subagent", agent: "explore", parentID: "ses_worker_1" },
        { id: "ses_other_1", parentID: null },
        { id: "ses_other_2", parentID: null },
      ],
    );

    expect(links.get("ses_worker_1")).toEqual({
      coordinatorId: "ses_coord",
      taskId: "t1",
      taskTitle: "Coordinator epic",
    });
    expect(links.get("ses_worker_2")).toEqual({
      coordinatorId: "ses_coord",
      taskId: "t1",
      taskTitle: "Coordinator epic",
    });
    expect(links.has("ses_coord")).toBe(false);
    expect(links.has("ses_subagent")).toBe(false);
    expect(links.has("ses_other_1")).toBe(false);
  });

  const machines = [null, "beta", "gamma"] as const;

  // Each worker on a machine of its own, the coordinator on the server's
  propTest(
    "a worker on any machine maps to its coordinator on that machine's list, and only there",
    property(
      gen.array(gen.constantFrom(...machines), { minLength: 1, maxLength: 5 }),
      (placed) => {
        const workers = placed.map((machine, index) => ({
          id: `ses_worker_${index}`,
          machine,
        }));

        const shared = {
          ...task("t1", "Spread task", []),
          links: [
            {
              kind: "session" as const,
              ref: "ses_coord",
              machine: null,
              at: 1,
            },
            ...workers.map((worker, index) => ({
              kind: "session" as const,
              ref: worker.id,
              machine: worker.machine,
              at: 2 + index,
            })),
          ],
        } satisfies Domain.Task;

        for (const here of machines) {
          // Each machine's own sessions, the coordinator only on the server's
          const listed = [
            ...(here === null
              ? [{ id: "ses_coord", agent: "coordinator", parentID: null }]
              : []),
            ...workers
              .filter((worker) => worker.machine === here)
              .map((worker) => ({ id: worker.id, parentID: null })),
          ];

          const links = workerLinksOf([shared], listed, here);

          for (const worker of workers) {
            const found = links.get(worker.id)?.coordinatorId;

            if (worker.machine === here) expect(found).toBe("ses_coord");
            else expect(found).toBeUndefined();
          }

          expect(links.has("ses_coord")).toBe(false);
        }
      },
    ),
  );
});

describe("archiveEach", () => {
  const machines = ["", "station", "desktop"] as const;
  const ids = ["ses_a", "ses_b", "ses_c", "ses_d"] as const;

  propTest(
    "archives each session named once on its machine, and reports exactly the ones that failed",
    property(
      gen.array(
        gen.tuple(gen.constantFrom(...ids), gen.constantFrom(...machines)),
        { minLength: 1, maxLength: 8 },
      ),
      gen.uniqueArray(gen.constantFrom(...ids), { maxLength: 4 }),
      async (asked, failingIds) => {
        const failing: ReadonlyArray<string> = failingIds;
        const calls: Array<string> = [];

        const outcome = await Effect.runPromise(
          archiveEach(
            asked.map(([id, machine]) => ({
              id,
              ...(machine !== "" && { machine }),
            })),
            "station",
            (machine, id) =>
              Effect.suspend(() => {
                calls.push(`${machine}/${id}`);

                return failing.includes(id)
                  ? Effect.fail(
                      new Api.ChatUnavailable({ message: `${id} is gone` }),
                    )
                  : Effect.void;
              }),
          ),
        );

        // An unnamed machine is the server's own
        const expected = [
          ...new Set(
            asked.map(
              ([id, machine]) =>
                `${machine === "" ? "station" : machine}/${id}`,
            ),
          ),
        ].toSorted();

        expect(calls.toSorted()).toEqual(expected);

        const key = (each: { id: string; machine: string }) =>
          `${each.machine}/${each.id}`;

        expect(
          [...outcome.archived.map(key), ...outcome.failed.map(key)].toSorted(),
        ).toEqual(expected);

        for (const each of outcome.failed) {
          expect(failing).toContain(each.id);
          expect(each.error).toBe(`${each.id} is gone`);
        }

        for (const each of outcome.archived)
          expect(failing).not.toContain(each.id);
      },
    ),
  );
});

describe("archiveTree", () => {
  propTest(
    "archives a session and everything under it, deepest first, and nothing else",
    property(
      gen.array(gen.tuple(gen.int({ min: 0, max: 99 }), gen.bool()), {
        minLength: 1,
        maxLength: 14,
      }),
      gen.int({ min: 0, max: 99 }),
      async (nodes, pick) => {
        // Each session's parent is an earlier one, or none
        const sessions = nodes.map(([choice, archived], index) => ({
          id: `ses_${index}`,
          parent:
            choice % (index + 1) === 0
              ? null
              : `ses_${(choice % (index + 1)) - 1}`,
          archived,
        }));

        const root = `ses_${pick % sessions.length}`;
        const calls: Array<string> = [];

        const archived = await Effect.runPromise(
          archiveTree(
            root,
            (id) =>
              Effect.succeed(
                sessions
                  .filter((each) => each.parent === id)
                  .map(({ id: child, archived: done }) => ({
                    id: child,
                    archived: done,
                  })),
              ),
            (id) => Effect.sync(() => void calls.push(id)),
          ),
        );

        const under = new Set([root]);

        for (const each of sessions)
          if (each.parent !== null && under.has(each.parent))
            under.add(each.id);

        const expected = sessions
          .filter(
            (each) =>
              under.has(each.id) && (each.id === root || !each.archived),
          )
          .map((each) => each.id);

        expect(calls.toSorted()).toEqual(expected.toSorted());
        expect(archived).toEqual(calls);
        expect(calls.at(-1)).toBe(root);

        // A subagent goes before the session above it
        for (const [index, id] of calls.entries()) {
          let parent = sessions.find((each) => each.id === id)?.parent ?? null;

          while (parent !== null && parent !== root) {
            if (calls.includes(parent))
              expect(calls.indexOf(parent)).toBeGreaterThan(index);
            parent =
              sessions.find((each) => each.id === parent)?.parent ?? null;
          }
        }
      },
    ),
  );
});

describe("rankChatModels", () => {
  test("resolves provider names from API map with clean slug fallbacks", () => {
    const names = new Map([["custom-ai", "Custom AI"]]);

    expect(formatProviderName("custom-ai", names)).toBe("Custom AI");
    expect(formatProviderName("github-copilot", names)).toBe("GitHub Copilot");
    expect(formatProviderName("claude-agent", names)).toBe("Claude Agent");
    expect(formatProviderName("opencode", names)).toBe("OpenCode");
    expect(formatProviderName("my-provider", names)).toBe("My Provider");
  });

  test("orders favorites, then recents, then provider groups alphabetically with preferred variants", () => {
    const providerNames = new Map([
      ["github-copilot", "GitHub Copilot"],
      ["claude-agent", "Claude Agent"],
      ["opencode", "OpenCode"],
    ]);

    const ranked = rankChatModels(
      [
        {
          id: "zebra",
          providerID: "opencode",
          name: "Zebra",
          variants: [{ id: "low" }, { id: "high" }],
        },
        {
          id: "opus",
          providerID: "claude-agent",
          name: "Opus",
          variants: [{ id: "medium" }, { id: "high" }],
        },
        {
          id: "gemini-4-neon",
          providerID: "github-copilot",
          name: "Gemini 4 Neon",
          variants: [{ id: "low" }, { id: "high" }],
        },
        {
          id: "alpha",
          providerID: "opencode",
          name: "Alpha",
          variants: [{ id: "low" }],
        },
        {
          id: "gpt-6.3",
          providerID: "github-copilot",
          name: "GPT 6.3",
          variants: [],
        },
        {
          id: "deprecated-one",
          providerID: "opencode",
          name: "Old",
          status: "deprecated",
        },
      ],
      providerNames,
      {
        favorite: [
          { providerID: "claude-agent", modelID: "opus" },
          { providerID: "github-copilot", modelID: "gemini-4-neon" },
        ],
        recent: [
          { providerID: "github-copilot", modelID: "gemini-4-neon" },
          { providerID: "opencode", modelID: "zebra" },
        ],
        variant: {
          "claude-agent/opus": "high",
          "opencode/alpha": "nonexistent",
        },
      },
    );

    expect(ranked.map((m) => `${m.providerID}/${m.id}`)).toEqual([
      "claude-agent/opus",
      "github-copilot/gemini-4-neon",
      "opencode/zebra",
      "github-copilot/gpt-6.3",
      "opencode/alpha",
    ]);

    expect(ranked[0]).toMatchObject({
      providerName: "Claude Agent",
      favorite: true,
      recent: false,
      preferredVariant: "high",
    });
    expect(ranked[1]).toMatchObject({
      providerName: "GitHub Copilot",
      favorite: true,
      recent: true,
      preferredVariant: null,
    });
    expect(ranked[2]).toMatchObject({
      favorite: false,
      recent: true,
    });
    expect(ranked[4]?.preferredVariant).toBeNull();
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

describe("frameOf", () => {
  test("maps execution endings to Working(false) and ignores other sessions", () => {
    const target = Option.some("ses_1");

    expect(
      frameOf(
        { type: "session.execution.started", data: { sessionID: "ses_1" } },
        target,
      ),
    ).toEqual(Option.some(Api.ChatWorking.make({ working: true })));

    expect(
      frameOf(
        { type: "session.execution.succeeded", data: { sessionID: "ses_1" } },
        target,
      ),
    ).toEqual(Option.some(Api.ChatWorking.make({ working: false })));

    expect(
      frameOf(
        { type: "session.execution.failed", data: { sessionID: "ses_2" } },
        target,
      ),
    ).toEqual(Option.none());
  });
});

describe("computeSessionContext (tear property)", () => {
  const model: Api.ChatModelRef = {
    providerID: "github-copilot",
    id: "claude-sonnet-5.5",
    variant: "high",
  };

  propTest(
    "pressure band, limiting budget and validity gates hold for every token and limit combination",
    property(
      gen.int({ min: 0, max: 120 }),
      gen.int({ min: 0, max: 120 }),
      gen.int({ min: 0, max: 60 }),
      gen.int({ min: 0, max: 40 }),
      gen.int({ min: 10, max: 200 }),
      gen.option(gen.int({ min: 10, max: 200 })),
      gen.bool(),
      gen.bool(),
      (
        input,
        cacheRead,
        output,
        reasoning,
        contextLimit,
        inputLimit,
        afterCompaction,
        reverted,
      ) => {
        const catalog = new Map([
          [
            "github-copilot/claude-sonnet-5.5",
            {
              name: "Claude Sonnet 5.5",
              context: contextLimit,
              input: inputLimit ?? null,
            },
          ],
        ]);

        const result = computeSessionContext({
          model,
          reverted,
          catalog,
          sample: {
            latestAssistant: {
              model,
              created: 1000,
              tokens: {
                input,
                output,
                reasoning,
                cache: { read: cacheRead, write: 0 },
              },
            },
            afterCompaction,
            messageCount: 2,
            waiting: false,
          },
        });

        const total = input + cacheRead + output + reasoning;
        const usable = afterCompaction && !reverted && total > 0;

        if (!usable) {
          expect(result.pressure).toBe("unknown");
          expect(result.pressurePercent).toBeNull();
          expect(result.usedTokens).toBeNull();
          expect(result.limitingBudget).toBeNull();

          return;
        }

        expect(result.usedTokens).toBe(total);
        expect(result.inputTokens).toBe(input + cacheRead);
        expect(result.pressurePercent).not.toBeNull();

        const pct = result.pressurePercent ?? 0;

        if (pct >= 100) expect(result.pressure).toBe("at-limit");
        else if (pct >= 70) expect(result.pressure).toBe("review");
        else expect(result.pressure).toBe("below-threshold");

        if (
          result.inputPercent !== null &&
          result.percent !== null &&
          result.inputPercent > result.percent
        ) {
          expect(result.limitingBudget).toBe("input");
        } else {
          expect(result.limitingBudget).toBe("context");
        }
      },
    ),
  );
});
