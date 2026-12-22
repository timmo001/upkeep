/**
 * What model-check recommends: each role's tasks, the models in its lists
 * scored with the source and rank of every figure, the best few outside them
 * that OpenCode serves (never a retired or unserved one), a listed model the
 * table doesn't know shown with no figures, the stand-in note on review, a
 * retired or unserved listed model marked, and the names near the top of a
 * ranking the table doesn't map. Plus the name table's own rules: names match
 * exactly, never fuzzily.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { Result } from "effect";
import { known, knownFor, splitArena } from "./names.ts";
import { recommend, othersShown, roleTasks, type Input } from "./recommend.ts";
import { arenaBoard, livebenchBoards, type Board } from "./rankings.ts";
import {
  arenaAgent,
  arenaWebdev,
  livebenchCategories,
  livebenchCsv,
  served,
} from "./testing.ts";

const live = livebenchBoards(livebenchCsv, livebenchCategories);

const boards: ReadonlyArray<Board> = [
  ...(Result.isSuccess(live) ? live.success : []),
  arenaBoard("arena-agent", arenaAgent),
  arenaBoard("arena-webdev", arenaWebdev),
];

const defaults: Input["lists"] = {
  coordinator: ["github-copilot/claude-opus-5.5"],
  researcher: ["github-copilot/gemini-4-neon"],
  investigator: ["github-copilot/claude-opus-5.5"],
  builder: ["github-copilot/claude-sonnet-5.5"],
  reviewer: ["github-copilot/gemini-4-neon"],
  quick: ["github-copilot/claude-sonnet-5.5"],
};

const recommended = (lists: Input["lists"] = defaults) =>
  recommend({ boards, lists, served });

const of = (role: keyof typeof defaults, lists?: Input["lists"]) => {
  const found = recommended(lists).roles.find((entry) => entry.role === role);

  if (found === undefined) throw new Error(`No ${role} recommendation`);

  return found;
};

test("every role gets its tasks, and review says it has no ranking of its own", () => {
  const all = recommended().roles;

  expect(all.map((entry) => [entry.role, entry.tasks])).toEqual([
    ["coordinator", ["long-agentic", "reasoning"]],
    ["researcher", ["research"]],
    ["investigator", ["coding", "reasoning"]],
    ["builder", ["coding", "long-agentic"]],
    ["reviewer", ["coding"]],
    ["quick", ["coding"]],
  ]);

  expect(
    all.filter((entry) => entry.note !== undefined).map((entry) => entry.role),
  ).toEqual(["reviewer"]);

  expect(of("reviewer").note).toBe(
    "No independent ranking for code review exists. Coding is shown as a stand-in.",
  );
});

test("a listed model carries each figure with its source, task and rank, and the smallest context that serves it", () => {
  const builder = of("builder");

  expect(builder.listed).toHaveLength(1);

  const sonnet = builder.listed[0];

  expect(sonnet?.name).toBe("Claude Sonnet 5.5");
  expect<ReadonlyArray<string> | undefined>(sonnet?.models).toEqual([
    "github-copilot/claude-sonnet-5.5",
  ]);
  expect<ReadonlyArray<string> | undefined>(sonnet?.listed).toEqual([
    "github-copilot/claude-sonnet-5.5",
  ]);
  expect(sonnet?.context).toBe(432_000);

  expect(
    sonnet?.scores.map((score) => [
      score.task,
      score.source,
      score.value,
      score.rank,
      score.of,
      score.detail,
    ]),
  ).toEqual([
    ["coding", "livebench", 68.7, 9, 13, undefined],
    ["coding", "arena-webdev", 1771.1, 5, 7, "xHigh"],
    ["long-agentic", "livebench", 62.5, 8, 13, undefined],
    ["long-agentic", "arena-agent", 0.18, 7, 9, "Max"],
  ]);
});

test("the best few outside the lists are the top of LiveBench's mean on the role's tasks, among what's served", () => {
  expect(of("builder").others.map((each) => each.name)).toEqual([
    "GPT-6.3 Astra",
    "Claude Fable 5.2",
    "Gemini 4 Neon",
  ]);

  // Fable and Neon share first place on research, so the order beyond them is the figures'
  expect(of("researcher").others.map((each) => each.name)).toEqual([
    "Claude Fable 5.2",
    "Gemini 4 Carbon",
    "Gemini Helium",
  ]);
});

test("a model that isn't served or is retired is never offered, and a model outside the table is never guessed at", () => {
  const offered = recommended().roles.flatMap((entry) =>
    entry.others.flatMap((each) => each.models),
  );

  // Hydrogen and Grok are in the table and the rankings, but this machine doesn't serve them
  expect(offered).not.toContain("github-copilot/gemini-4-hydrogen");
  expect(offered).not.toContain("github-copilot/grok-4.7");
  expect(offered).not.toContain("claude-agent/fable");
});

test("a model with two providers lists those in the lists, in the table's order", () => {
  const found = of("coordinator", {
    ...defaults,
    coordinator: ["claude-agent/sonnet", "github-copilot/claude-sonnet-5.6"],
  });

  expect(found.listed).toHaveLength(1);
  expect<ReadonlyArray<string> | undefined>(found.listed[0]?.models).toEqual([
    "github-copilot/claude-sonnet-5.6",
    "claude-agent/sonnet",
  ]);
  expect<ReadonlyArray<string> | undefined>(found.listed[0]?.listed).toEqual([
    "github-copilot/claude-sonnet-5.6",
    "claude-agent/sonnet",
  ]);
});

test("a listed model the table doesn't know is shown with no figures, and a retired or unserved one is marked", () => {
  const found = of("quick", {
    ...defaults,
    quick: [
      "github-copilot/claude-sonnet-5.5",
      "acme/mystery",
      "claude-agent/fable",
    ],
  });

  const byName = Object.fromEntries(
    found.listed.map((each) => [each.name, each]),
  );

  expect(Object.keys(byName).toSorted()).toEqual([
    "Claude Sonnet 5.5",
    "acme/mystery",
    "claude-agent/fable",
  ]);

  const mystery = byName["acme/mystery"];

  expect<ReadonlyArray<string> | undefined>(mystery?.models).toEqual([
    "acme/mystery",
  ]);
  expect<ReadonlyArray<string> | undefined>(mystery?.listed).toEqual([
    "acme/mystery",
  ]);
  expect(mystery?.scores).toEqual([]);
  expect(mystery?.problem).toBe("not-served");

  expect(byName["claude-agent/fable"]?.problem).toBe("retired");
  expect(byName["claude-agent/fable"]?.context).toBe(432_000);
  expect(byName["Claude Sonnet 5.5"]?.problem).toBeUndefined();
});

test("the names near the top of a ranking that the table doesn't have are reported, once each, and the rest aren't", () => {
  const { unmapped } = recommended();

  expect(unmapped.map((each) => [each.source, each.name])).toContainEqual([
    "livebench",
    "gpt-6.2-sol",
  ]);

  expect(unmapped.map((each) => [each.source, each.name])).toContainEqual([
    "arena-agent",
    "MiniMax-M4",
  ]);

  // Thirteenth on Arena's web development board
  expect(unmapped.map((each) => each.name)).not.toContain("MAI-Code-2.1");

  expect(unmapped.every((each) => each.rank <= 10)).toBe(true);

  const keys = unmapped.map((each) => `${each.source} ${each.name}`);

  expect(new Set(keys).size).toBe(keys.length);
});

test("a name matches only exactly, and an Arena name splits only on an effort it knows", () => {
  expect(knownFor("livebench", "claude-opus-5.5")?.name).toBe(
    "Claude Opus 5.5",
  );
  expect(knownFor("livebench", "claude-opus-5")).toBeUndefined();
  expect(knownFor("livebench", "Claude Opus 5.5")).toBeUndefined();
  expect(knownFor("arena-agent", "Claude Opus 5.5")?.name).toBe(
    "Claude Opus 5.5",
  );
  expect(knownFor("arena-agent", "Claude Opus 5.5 (Max)")).toBeUndefined();
  expect(knownFor("arena-webdev", "MAI-Code-2.1")).toBeUndefined();

  expect(splitArena("Claude Opus 5.5 (Max)")).toEqual({
    name: "Claude Opus 5.5",
    effort: "Max",
  });

  expect(splitArena("Mistral 5 Flash (max)")).toEqual({
    name: "Mistral 5 Flash",
    effort: "max",
  });

  expect(splitArena("Qwen3.8-Max (0902)")).toEqual({
    name: "Qwen3.8-Max (0902)",
    effort: undefined,
  });

  expect(splitArena("MiniMax-M4")).toEqual({
    name: "MiniMax-M4",
    effort: undefined,
  });
});

test("every model in the table is on one row, and every OpenCode model on one row only", () => {
  const names = known.map((row) => row.name);

  expect(new Set(names).size).toBe(names.length);

  const models = known.flatMap((row) => row.models);

  expect(new Set(models).size).toBe(models.length);
});

const everyKnown = known.flatMap((row) => row.models);

const lists = gen.array(gen.constantFrom(...everyKnown), {
  minLength: 1,
  maxLength: 4,
});

propTest(
  "outside a role's lists there are at most a few, none listed, best first",
  property(lists, (listed) => {
    const found = recommended({
      coordinator: listed,
      researcher: listed,
      investigator: listed,
      builder: listed,
      reviewer: listed,
      quick: listed,
    });

    for (const entry of found.roles) {
      expect(entry.others.length).toBeLessThanOrEqual(othersShown);
      expect(entry.tasks).toEqual(roleTasks[entry.role]);

      for (const other of entry.others) {
        expect(other.listed).toEqual([]);
        expect(other.models.some((model) => listed.includes(model))).toBe(
          false,
        );
      }

      const means = entry.others.map((other) => {
        const figures = entry.tasks.map(
          (task) =>
            other.scores.find(
              (score) => score.source === "livebench" && score.task === task,
            )?.value ?? 0,
        );

        return figures.reduce((sum, value) => sum + value, 0) / figures.length;
      });

      expect(means).toEqual(means.toSorted((a, b) => b - a));

      // Every model asked for is shown, whether the table knows it or not
      expect<ReadonlyArray<string>>(
        entry.listed.flatMap((each) => each.listed).toSorted(),
      ).toEqual([...new Set(listed)].toSorted());
    }
  }),
);
