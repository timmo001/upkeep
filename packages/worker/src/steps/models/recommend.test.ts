/**
 * What model-check recommends: each role's tasks, the models in its lists
 * scored with the source and rank of every figure, coding ordered by
 * FrontierCode and the other tasks by LiveBench (mixed by places), a model the
 * ordering source doesn't list left out of the order, the best few outside
 * them that OpenCode serves (never a retired or unserved one), a listed model
 * the table doesn't know shown with no figures, the stand-in note on review, a
 * retired or unserved listed model marked, and the names near the top of a
 * ranking the table doesn't map. Plus the name table's own rules: names match
 * exactly, never fuzzily.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { Result } from "effect";
import { known, knownFor, splitArena } from "./names.ts";
import {
  orderedBy,
  othersShown,
  recommend,
  roleTasks,
  type Input,
} from "./recommend.ts";
import {
  arenaBoard,
  frontierCodeBoard,
  livebenchBoards,
  type Board,
} from "./rankings.ts";
import {
  arenaAgent,
  arenaWebdev,
  frontierCodePage,
  frontierCodeScores,
  livebenchCategories,
  livebenchCsv,
  served,
} from "./testing.ts";

const live = livebenchBoards(livebenchCsv, livebenchCategories);

const coding = (
  scores: Parameters<typeof frontierCodePage>[0] = frontierCodeScores,
): ReadonlyArray<Board> => {
  const found = frontierCodeBoard(frontierCodePage(scores));

  return Result.isSuccess(found) ? [found.success.board] : [];
};

const others: ReadonlyArray<Board> = [
  ...(Result.isSuccess(live) ? live.success : []),
  arenaBoard("arena-agent", arenaAgent),
  arenaBoard("arena-webdev", arenaWebdev),
];

const boards: ReadonlyArray<Board> = [...coding(), ...others];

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
    "No independent ranking for code review exists. Coding is shown as a stand-in, ordered by FrontierCode.",
  );
});

test("a listed model carries each figure with its source, task and rank, and the smallest context that serves it", () => {
  const builder = of("builder", {
    ...defaults,
    builder: ["claude-agent/claude-fable-5-2"],
  });

  expect(builder.listed).toHaveLength(1);

  const fable = builder.listed[0];

  expect(fable?.name).toBe("Claude Fable 5.2");
  expect<ReadonlyArray<string> | undefined>(fable?.models).toEqual([
    "claude-agent/claude-fable-5-2",
  ]);
  expect<ReadonlyArray<string> | undefined>(fable?.listed).toEqual([
    "claude-agent/claude-fable-5-2",
  ]);
  expect(fable?.context).toBe(432_000);

  expect(
    fable?.scores.map((score) => [
      score.task,
      score.source,
      score.value,
      score.rank,
      score.of,
      score.detail,
    ]),
  ).toEqual([
    ["coding", "frontiercode", 50.18, 3, 15, "xhigh"],
    ["coding", "livebench", 79.2, 4, 13, undefined],
    ["coding", "arena-webdev", 1817.7, 3, 7, "xHigh"],
    ["long-agentic", "livebench", 82.9, 1, 13, undefined],
    ["long-agentic", "arena-agent", 0.3463, 1, 9, "Max"],
  ]);
});

/** The user's Quick list on 22 December. */
const quickList = [
  "github-copilot/claude-haiku-5.5",
  "github-copilot/gemini-helium",
  "github-copilot/gpt-6.3-astra",
  "github-copilot/claude-sonnet-5.6",
  "github-copilot/gemini-4-carbon",
  "github-copilot/gemini-4-neon",
  "github-copilot/claude-opus-5.6",
  "claude-agent/claude-fable-5-2",
];

const quickNames = (input: ReadonlyArray<Board>) =>
  recommend({
    boards: input,
    lists: { ...defaults, quick: quickList },
    served,
  }).roles.find((entry) => entry.role === "quick")?.listed;

test("coding is ordered by FrontierCode, not by LiveBench", () => {
  expect(quickNames(boards)?.map((each) => each.name)).toEqual([
    "Claude Opus 5.6",
    "Claude Sonnet 5.6",
    "Claude Fable 5.2",
    "Gemini 4 Neon",
    "GPT-6.3 Astra",
    "Gemini 4 Carbon",
    "Gemini Helium",
    "Claude Haiku 5.5",
  ]);
});

test("a model FrontierCode doesn't list has no place in the order, however LiveBench scores it", () => {
  const { "GPT-6.3 Astra": _unlisted, ...rest } = frontierCodeScores;
  const listed = quickNames([...coding(rest), ...others]);

  expect(listed?.at(-1)?.name).toBe("GPT-6.3 Astra");
  expect(listed?.at(-1)?.scores.map((score) => score.source)).toEqual([
    "livebench",
    "arena-webdev",
  ]);
});

test("without FrontierCode's board, coding isn't ordered by LiveBench instead, and nothing outside a list is offered", () => {
  const found = recommend({
    boards: others,
    lists: { ...defaults, quick: quickList },
    served,
  }).roles.find((entry) => entry.role === "quick");

  const names = found?.listed.map((each) => each.name) ?? [];

  expect(names).toEqual(names.toSorted((a, b) => a.localeCompare(b)));
  expect(found?.others).toEqual([]);
});

test("a role that mixes sources goes by the mean of the places, and a tie by the coding place", () => {
  // Neon: 5th on coding, 2nd on long agentic. Astra: 7th and 3rd. Fable: 3rd and 1st.
  const builder = of("builder", {
    ...defaults,
    builder: [
      "github-copilot/gpt-6.3-astra",
      "github-copilot/gemini-4-neon",
      "claude-agent/claude-fable-5-2",
    ],
  });

  expect(builder.listed.map((each) => each.name)).toEqual([
    "Claude Fable 5.2",
    "Gemini 4 Neon",
    "GPT-6.3 Astra",
  ]);

  // With Astra 4th on coding, both average 3.5 and its better coding place decides
  const tied = recommend({
    boards: [
      ...coding({
        ...frontierCodeScores,
        "Claude Opus 5.5": { max: 0.3 },
        "GPT-6.3 Astra": { max: 0.47 },
      }),
      ...others,
    ],
    lists: {
      ...defaults,
      builder: ["github-copilot/gemini-4-neon", "github-copilot/gpt-6.3-astra"],
    },
    served,
  }).roles.find((entry) => entry.role === "builder");

  expect(tied?.listed.map((each) => each.name)).toEqual([
    "GPT-6.3 Astra",
    "Gemini 4 Neon",
  ]);
});

test("the best few outside the lists are the top of the ordering sources on the role's tasks, among what's served", () => {
  expect(of("builder").others.map((each) => each.name)).toEqual([
    "Claude Fable 5.2",
    "Gemini 4 Neon",
    "GPT-6.3 Astra",
  ]);

  expect(of("quick").others.map((each) => each.name)).toEqual([
    "Claude Opus 5.6",
    "Claude Sonnet 5.6",
    "Claude Fable 5.2",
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
      "github-copilot/claude-sonnet-5.6",
      "acme/mystery",
      "claude-agent/fable",
    ],
  });

  const byName = Object.fromEntries(
    found.listed.map((each) => [each.name, each]),
  );

  expect(Object.keys(byName).toSorted()).toEqual([
    "Claude Sonnet 5.6",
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
  expect(byName["Claude Sonnet 5.6"]?.problem).toBeUndefined();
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

      // Best first: by the ordering source's figures, or by places where a role mixes two
      const sources = new Set(entry.tasks.map(orderedBy));

      const standings = entry.others.map((other) => {
        const figures = entry.tasks.map((task) => {
          const found = other.scores.find(
            (score) => score.task === task && score.source === orderedBy(task),
          );

          return sources.size > 1 ? -(found?.rank ?? 0) : (found?.value ?? 0);
        });

        return figures.reduce((sum, value) => sum + value, 0) / figures.length;
      });

      expect(standings).toEqual(standings.toSorted((a, b) => b - a));

      // Every model asked for is shown, whether the table knows it or not
      expect<ReadonlyArray<string>>(
        entry.listed.flatMap((each) => each.listed).toSorted(),
      ).toEqual([...new Set(listed)].toSorted());
    }
  }),
);
