/**
 * Tests `buildSessionTreeOptions`: nesting coordinator-started workers under
 * their coordinator session and keeping each worker's own subagents under it.
 */
import { describe, expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { OptionItem } from "@timmo001/groundwork-ui/gw-option-list.ts";
import type { Api } from "@upkeep/api";
import {
  buildSessionTreeOptions,
  decodeSessionOption,
  encodeSessionOption,
} from "./session-tree.ts";
import { phArchive, phGauge, phWarningCircle } from "./icons.ts";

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
  machine: "station",
  parentID: null,
  workerOf: null,
  taskId: null,
  taskTitle: null,
  agent: null,
  directory: null,
  branch: null,
  projectID: null,
  project: null,
  repo: null,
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
    expect(options[0]?.value).toBe(encodeSessionOption("station", "ses_coord"));
    expect(options[0]?.group).toBe("Coordinator");

    const worker = options[0]?.children?.[0];

    expect(worker?.value).toBe(encodeSessionOption("station", "ses_worker"));
    expect(worker?.description).toBe("Station · Worker · upkeep · 1m ago");
    expect(worker?.description).not.toContain("upkeep-agent-worker");
    expect(worker?.keywords).toContain("worker");
    expect(worker?.keywords).toContain("station");
    expect(worker?.keywords).toContain("Station");
    expect(worker?.keywords).toContain("Coordinator epic");
    expect(worker?.chip).toBeUndefined();
    expect(worker?.chipBusy).toBe(true);
    expect(worker?.chipLabel).toBe("Working");

    const subagent = worker?.children?.[0];

    expect(subagent?.value).toBe(encodeSessionOption("station", "ses_sub"));
    expect(subagent?.description).toBe("Station · explore · upkeep · 1m ago");
  });

  test("labels sessions from multiple machines, includes pane agents and lists offline machines", () => {
    const options = buildSessionTreeOptions(
      [
        summary({
          id: "ses_station",
          machine: "station",
          title: "Coordinator",
          agent: "coordinator",
          isCoordinator: true,
          updatedAt: 3000,
        }),
        summary({
          id: "ses_desktop",
          machine: "desktop",
          title: "Frontend work",
          agent: "build",
          project: "frontend",
          updatedAt: 2000,
        }),
        summary({
          id: "pane:w1:p2",
          machine: "desktop",
          kind: "claude",
          pane: "w1:p2",
          title: "Refactor auth",
          agent: "Claude Code",
          project: "upkeep",
          updatedAt: 1000,
        }),
      ],
      stubAgo,
      [
        { machine: "station", online: true, error: null, capped: false },
        { machine: "desktop", online: true, error: null, capped: false },
        {
          machine: "laptop",
          online: false,
          error: "laptop is offline: its worker isn't connected to the server",
          capped: false,
        },
      ],
    );

    expect(options).toHaveLength(4);
    expect(options[0]?.description).toContain("Station");
    expect(options[1]?.value).toBe(
      encodeSessionOption("desktop", "ses_desktop"),
    );
    expect(options[1]?.description).toBe("Desktop · build · frontend · 1m ago");

    const paneOpt = options[2];

    expect(paneOpt?.value).toBe(encodeSessionOption("desktop", "pane:w1:p2"));
    expect(paneOpt?.description).toBe(
      "Desktop · Claude Code · upkeep · pane w1:p2",
    );
    expect(paneOpt?.keywords).toContain("claude");
    expect(paneOpt?.keywords).toContain("w1:p2");

    const offlineOpt = options[3];

    expect(offlineOpt?.group).toBe("Offline");
    expect(offlineOpt?.label).toBe("Laptop");
    expect(offlineOpt?.chip).toBe("Offline");
    expect(offlineOpt?.disabled).toBe(true);
    expect(offlineOpt?.description).toContain("laptop is offline");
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
    expect(options[0]?.value).toBe(
      encodeSessionOption("station", "ses_worker"),
    );
    expect(options[0]?.group).toBe("Sessions");
    expect(options[0]?.description).toBe(
      "Station · Worker · Follow-up task · 1m ago",
    );
  });

  const ids = ["s0", "s1", "s2", "s3", "s4"] as const;

  const sessionTreeGen = gen
    .array(
      gen.record({
        id: gen.constantFrom(...ids),
        parentID: gen.option(gen.constantFrom(...ids, "missing")),
        workerOf: gen.option(gen.constantFrom(...ids, "missing")),
        isCoordinator: gen.bool(),
        archived: gen.bool(),
        working: gen.bool(),
        updatedAt: gen.int({ min: 0, max: 10 }),
      }),
      { minLength: 0, maxLength: 6 },
    )
    .map((items) => {
      const seen = new Set<string>();

      return items
        .filter((item) => {
          if (seen.has(item.id)) return false;

          seen.add(item.id);

          return true;
        })
        .map((item) =>
          summary({
            id: item.id,
            title: `Session ${item.id}`,
            parentID: item.parentID ?? null,
            workerOf: item.workerOf ?? null,
            isCoordinator: item.isCoordinator,
            archived: item.archived,
            working: item.working,
            updatedAt: item.updatedAt,
          }),
        );
    });

  const flattenTree = (
    nodes: ReadonlyArray<OptionItem>,
    parent: string | null = null,
  ): Array<{ readonly id: string; readonly parent: string | null }> =>
    nodes.flatMap((node) => [
      { id: node.value, parent },
      ...(node.children !== undefined
        ? flattenTree(node.children, node.value)
        : []),
    ]);

  propTest(
    "chips carry state and context as icons with labels, never the word context in the chip text",
    property(
      gen.record({
        state: gen.constantFrom("idle", "working", "blocked"),
        archived: gen.bool(),
        percent: gen.option(gen.int({ min: 0, max: 100 })),
      }),
      ({ state, archived, percent }) => {
        const pressure =
          percent === null || percent === undefined
            ? "unknown"
            : percent >= 100
              ? "at-limit"
              : percent >= 70
                ? "review"
                : "below-threshold";

        const [option] = buildSessionTreeOptions(
          [
            summary({
              id: "s0",
              title: "S",
              state,
              working: state === "working",
              archived,
              context: {
                usedTokens: null,
                inputTokens: null,
                windowTokens: null,
                inputLimitTokens: null,
                percent: null,
                inputPercent: null,
                pressurePercent: percent ?? null,
                limitingBudget: null,
                pressure,
                reason: null,
              },
            }),
          ],
          stubAgo,
        );

        const known = percent !== null && percent !== undefined;
        const tone = option?.chipTone;

        const archivedOnly =
          state === "idle" &&
          archived &&
          pressure !== "at-limit" &&
          pressure !== "review";

        expect(option?.chip ?? "").not.toMatch(/context|working|blocked/i);

        if (known && !archivedOnly) {
          expect(option?.chip).toBe(`${Math.round(percent)}%`);
          expect(option?.chipIcons).toContain(phGauge);
          expect(option?.chipLabel).toContain(
            `${Math.round(percent)}% context used`,
          );
        } else {
          expect(option?.chip).toBeUndefined();
          expect(option?.chipIcons ?? []).not.toContain(phGauge);
        }

        if (state === "blocked") {
          expect(option?.chipIcons?.[0]).toBe(phWarningCircle);
          expect(option?.chipLabel).toStartWith("Blocked");
          expect(tone).toBe("danger");
        } else if (state === "working") {
          expect(option?.chipBusy).toBe(true);
          expect(option?.chipLabel).toStartWith("Working");
        } else if (
          archived &&
          pressure !== "at-limit" &&
          pressure !== "review"
        ) {
          expect(option?.chipIcons).toEqual([phArchive]);
          expect(option?.chipLabel).toBe("Archived");
          expect(option?.chip).toBeUndefined();
        }

        if (state !== "working") expect(option?.chipBusy).toBeUndefined();
      },
    ),
  );

  propTest(
    "buildSessionTreeOptions produces unique nodes with valid parent nesting and root ordering",
    property(sessionTreeGen, (sessions) => {
      const options = buildSessionTreeOptions(sessions, stubAgo);
      const flat = flattenTree(options);
      const byId = new Map(sessions.map((item) => [item.id, item]));

      // No duplicate session IDs anywhere in the tree
      expect(new Set(flat.map((entry) => entry.id)).size).toBe(flat.length);

      // Every nested child matches its parentID ?? workerOf
      for (const entry of flat) {
        const item = byId.get(decodeSessionOption(entry.id).id);

        expect(item).toBeDefined();

        if (entry.parent !== null && item !== undefined) {
          expect(item.parentID ?? item.workerOf).toBe(
            decodeSessionOption(entry.parent).id,
          );
        }
      }

      // Active coordinators appear before non-coordinator roots
      let seenNonActiveCoord = false;

      for (const root of options) {
        const item = byId.get(decodeSessionOption(root.value).id);

        const activeCoord =
          item !== undefined && item.isCoordinator && !item.archived;

        if (!activeCoord) seenNonActiveCoord = true;
        else expect(seenNonActiveCoord).toBe(false);
      }
    }),
  );
});
