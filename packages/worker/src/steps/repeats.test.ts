/**
 * Properties of the Repeats section: a failure outside the last seven days
 * never counts, a group below two never shows, and each automation and
 * repository shows at most once, with the larger of its held and logged
 * failures as its size.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { type Failure, repeatAt, repeatsOf, window } from "./repeats.ts";

const now = 10 * window;

const failure = gen
  .record({
    source: gen.constantFrom("held", "log"),
    ago: gen.int({ min: -1000, max: 2 * window }),
    automation: gen.constantFrom("deps", "skills", "ci"),
    repo: gen.constantFrom("timmo001/upkeep", "timmo001/skills", undefined),
  })
  .map((each): Failure => ({
    source: each.source,
    at: now - each.ago,
    text: `${each.automation} failed`,
    automation: each.automation,
    repo: each.repo,
  }));

propTest(
  "a failure outside the window never counts",
  property(gen.array(failure, { maxLength: 30 }), (failures) => {
    const inside = failures.filter(
      (each) => each.at <= now && each.at >= now - window,
    );

    expect(repeatsOf(now, failures)).toEqual(repeatsOf(now, inside));
  }),
);

propTest(
  "every repeat has at least two failures from one source, and each automation and repository shows once",
  property(gen.array(failure, { maxLength: 30 }), (failures) => {
    const found = repeatsOf(now, failures);

    for (const each of found)
      expect(Math.max(each.held, each.errors)).toBeGreaterThanOrEqual(repeatAt);

    const keys = found.map((each) => `${each.label}|${each.repo ?? ""}`);

    expect(new Set(keys).size).toBe(keys.length);
  }),
);

propTest(
  "the most frequent repeat comes first",
  property(gen.array(failure, { maxLength: 30 }), (failures) => {
    const sizes = repeatsOf(now, failures).map((each) =>
      Math.max(each.held, each.errors),
    );

    expect(sizes).toEqual(sizes.toSorted((a, b) => b - a));
  }),
);
