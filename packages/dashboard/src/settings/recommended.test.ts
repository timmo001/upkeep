/**
 * Add's insert and the words around it: a model goes in at the place the
 * user picks, with the others kept in order, and one already in the list is
 * never added twice. A recommended model is in the list by its place or is
 * offered. Figures are worded as their sources state them.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import {
  appliedText,
  contextText,
  orderText,
  places,
  placeText,
  positionsOf,
  scoreText,
  standingIn,
  unorderedText,
  withModelAt,
} from "./recommended.ts";

const model = gen.constantFrom(
  "github-copilot/claude-opus-5.5#high",
  "github-copilot/gemini-4-neon#medium",
  "claude-agent/opus",
  "github-copilot/gpt-6.3-astra",
);

const list = gen.array(model, { maxLength: 4 });

propTest(
  "a model goes in at the place picked, the rest keep their order, and one already there stays once",
  property(list, gen.int({ min: -2, max: 6 }), (entries, at) => {
    const chosen = "acme/new-model";
    const next = withModelAt(entries, chosen, at);

    expect(next).toHaveLength(entries.length + 1);
    expect(next.indexOf(chosen)).toBe(
      Math.min(Math.max(0, at), entries.length),
    );
    expect(next.filter((entry) => entry !== chosen)).toEqual(entries);

    // Offered again, with another variant, nothing changes
    expect(withModelAt(next, `${chosen}#high`, 0)).toEqual(next);
  }),
);

propTest(
  "a recommended model is either in the list, by its place, or offered",
  property(list, list, list, (entries, listed, others) => {
    const ranked = (name: string) => ({ models: [name] as const });
    const entry = { listed: listed.map(ranked), others: others.map(ranked) };
    const { outside, inList, elsewhere } = standingIn(entries, entry);

    expect([...outside, ...inList, ...elsewhere]).toHaveLength(
      listed.length + others.length,
    );

    for (const found of inList)
      expect(positionsOf(entries, found.models)).not.toEqual([]);

    for (const found of [...outside, ...elsewhere])
      expect(positionsOf(entries, found.models)).toEqual([]);

    expect(
      inList.map((found) => positionsOf(entries, found.models)[0] ?? 0),
    ).toEqual(
      inList
        .map((found) => positionsOf(entries, found.models)[0] ?? 0)
        .toSorted((a, b) => a - b),
    );
  }),
);

test("a place is counted from 1, variant aside, and said for each entry", () => {
  expect(positionsOf(["a/b#high", "c/d", "a/e"], ["a/b", "a/e"])).toEqual([
    1, 3,
  ]);
  expect(placeText([2])).toBe("Place 2");
  expect(placeText([1, 3])).toBe("Places 1 and 3");
});

test("each place Add offers is named by what it follows", () => {
  expect(places([])).toEqual([{ value: "0", label: "First" }]);

  expect(
    places(["github-copilot/claude-sonnet-5.5#high", "claude-agent/opus"]),
  ).toEqual([
    { value: "0", label: "First" },
    { value: "1", label: "After github-copilot/claude-sonnet-5.5" },
    { value: "2", label: "Last, after claude-agent/opus" },
  ]);
});

test("a figure says what it is for, where it places and the effort it was for", () => {
  expect(
    scoreText({
      task: "coding",
      source: "livebench",
      value: 79.24,
      rank: 3,
      of: 13,
    }),
  ).toBe("coding 79.2 (3rd of 13)");

  expect(
    scoreText({
      task: "long-agentic",
      source: "arena-agent",
      value: 0.2755,
      rank: 11,
      of: 78,
      detail: "Max",
    }),
  ).toBe("0.28 at Max (11th of 78)");

  expect(
    scoreText({
      task: "coding",
      source: "arena-webdev",
      value: 1771.1,
      rank: 22,
      of: 173,
    }),
  ).toBe("1771 (22nd of 173)");
});

test("what orders a role is said, with places when two sources set it", () => {
  expect(orderText(["coding"])).toBe("Ordered by FrontierCode on coding.");
  expect(orderText(["long-agentic", "reasoning"])).toBe(
    "Ordered by LiveBench on long agentic and reasoning.",
  );
  expect(orderText(["coding", "long-agentic"])).toBe(
    "Ordered by the mean of each model's places: coding on FrontierCode, long agentic on LiveBench.",
  );
});

test("a model without the ordering source's figure says so, whatever else it has", () => {
  const scores = [
    {
      task: "coding",
      source: "livebench",
      value: 80,
      rank: 1,
      of: 9,
    },
  ] as const;

  expect(unorderedText(["coding"], scores)).toBe(
    "Not ordered: no FrontierCode coding score",
  );
  expect(
    unorderedText(["coding"], [{ ...scores[0], source: "frontiercode" }]),
  ).toBeUndefined();
});

test("a context window is said as the picker says it", () => {
  expect(contextText(432_000)).toBe("432k");
  expect(contextText(1_048_576)).toBe("1M");
  expect(contextText(1_000_000)).toBe("1M");
});

test("what Add did is said in the list's own words", () => {
  expect(
    appliedText("Claude Fable 5.2", "builder", ["a/b", "c/d", "e/f"], "c/d"),
  ).toBe("Claude Fable 5.2 is 2nd in the builder list. Save to keep it.");

  expect(appliedText("Claude Fable 5.2", "builder", ["a/b"], "x/y")).toBe(
    "Claude Fable 5.2 is already in the builder list.",
  );
});
