/**
 * Tests the presets Select in Sessions & subagents offers: they tick only
 * rows that show and can be archived, never a session in a turn or a
 * coordinator with open tasks, and each ticks what it says.
 */
import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { Api, Domain } from "@upkeep/api";
import {
  canArchive,
  inTurn,
  presetValues,
  type SelectPreset,
} from "./session-select.ts";
import { decodeSessionOption, encodeSessionOption } from "./session-tree.ts";

const day = 24 * 60 * 60 * 1000;
const now = 30 * day;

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

const states = ["working", "blocked", "idle", "finished"] as const;
const machines = ["station", "desktop"] as const;
const titles = ["Upkeep Shepherd row", "Wiki update", "Review"] as const;

const sessionGen = gen.record({
  machine: gen.constantFrom(...machines),
  title: gen.constantFrom(...titles),
  state: gen.constantFrom(...states),
  working: gen.bool(),
  archived: gen.bool(),
  pane: gen.bool(),
  coordinator: gen.bool(),
  worker: gen.bool(),
  task: gen.constantFrom(null, "t_open", "t_done"),
  age: gen.int({ min: 0, max: 10 }),
  shown: gen.bool(),
});

const presetGen = gen.oneOf(
  gen
    .constantFrom(1, 3, 7)
    .map((days): SelectPreset => ({ kind: "older", days })),
  gen.constantFrom<SelectPreset>(
    { kind: "idle" },
    { kind: "finished-workers" },
  ),
  gen
    .constantFrom(...titles)
    .map((title): SelectPreset => ({ kind: "title", title })),
  gen
    .constantFrom(...machines)
    .map((machine): SelectPreset => ({ kind: "machine", machine })),
);

const openTask: Domain.Task = {
  id: "t_open",
  title: "Open",
  state: "working",
  summary: null,
  links: [{ kind: "session", ref: "ses_0", machine: null, at: 1 }],
  createdAt: 0,
  updatedAt: 0,
  endedAt: null,
};

describe("presetValues", () => {
  propTest(
    "ticks only shown sessions it matches that can be archived, never one in a turn or a coordinator with open tasks",
    property(
      gen.array(sessionGen, { minLength: 1, maxLength: 8 }),
      presetGen,
      (drawn, preset) => {
        const sessions = drawn.map((each, index): Api.ChatSessionSummary => ({
          id: `ses_${index}`,
          machine: each.machine,
          ...(each.pane && { pane: `w1:p${index}`, kind: "claude" as const }),
          parentID: null,
          workerOf: each.worker ? "ses_coord" : null,
          taskId: each.worker ? each.task : null,
          taskTitle: null,
          title: each.title,
          agent: each.coordinator ? "coordinator" : null,
          directory: null,
          branch: null,
          projectID: null,
          project: null,
          repo: null,
          state: each.state,
          stateSince: 0,
          working: each.working,
          archived: each.archived,
          isCoordinator: each.coordinator,
          modelName: null,
          createdAt: 0,
          updatedAt: now - each.age * day + day / 2,
          costUsd: null,
          messageCount: null,
          context: emptyContext,
        }));

        const shown = new Set(
          sessions.flatMap((session, index) =>
            drawn[index]?.shown === true
              ? [encodeSessionOption(session.machine, session.id)]
              : [],
          ),
        );

        const ticked = presetValues(preset, sessions, shown, [openTask], now);

        expect(new Set(ticked).size).toBe(ticked.length);

        const byValue = new Map(
          sessions.map((session) => [
            encodeSessionOption(session.machine, session.id),
            session,
          ]),
        );

        for (const value of ticked) {
          const session = byValue.get(value);

          expect(session).toBeDefined();

          if (session === undefined) continue;

          expect(shown.has(value)).toBe(true);
          expect(canArchive(session)).toBe(true);
          expect(inTurn(session)).toBe(false);
          expect(session.isCoordinator && session.id === "ses_0").toBe(false);

          if (preset.kind === "older")
            expect(now - session.updatedAt).toBeGreaterThan(preset.days * day);

          if (preset.kind === "title") expect(session.title).toBe(preset.title);

          if (preset.kind === "machine")
            expect(session.machine).toBe(preset.machine);

          if (preset.kind === "finished-workers")
            expect(
              session.workerOf !== null &&
                (session.state === "finished" || session.taskId !== "t_open"),
            ).toBe(true);
        }

        // And it ticks every one it should
        const missed = [...shown].filter((value) => {
          const session = byValue.get(value);
          const { id } = decodeSessionOption(value);

          return (
            session !== undefined &&
            !ticked.includes(value) &&
            canArchive(session) &&
            !inTurn(session) &&
            !(session.isCoordinator && id === "ses_0") &&
            (preset.kind === "idle" ||
              (preset.kind === "title" && session.title === preset.title) ||
              (preset.kind === "machine" &&
                session.machine === preset.machine) ||
              (preset.kind === "older" &&
                now - session.updatedAt > preset.days * day))
          );
        });

        expect(missed).toEqual([]);
      },
    ),
  );
});
