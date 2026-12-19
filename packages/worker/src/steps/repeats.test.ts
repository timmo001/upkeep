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

propTest(
  "a held failure and its log rows group under their automation, whatever their text",
  property(
    gen.array(gen.int({ min: 1, max: 99999 }), { minLength: 4, maxLength: 6 }),
    (numbers) => {
      const found = repeatsOf(
        now,
        numbers.map((each, index): Failure => ({
          source: index % 2 === 0 ? "held" : "log",
          at: now - index,
          text:
            index % 2 === 0
              ? `Deps failed on run ${each}`
              : `deps exited with ${each}`,
          automation: "deps",
          repo: "timmo001/upkeep",
        })),
      );

      expect(found).toHaveLength(1);
      expect(found[0]?.label).toBe("deps");
    },
  ),
);

propTest(
  "without an automation, text that differs only in ids, times and numbers groups together",
  property(
    gen.array(gen.int({ min: 1, max: 99999 }), { minLength: 2, maxLength: 6 }),
    (numbers) => {
      const found = repeatsOf(
        now,
        numbers.map((each, index): Failure => ({
          source: "log",
          at: now - index,
          text: `Run run_01ABCDEFGH${each} failed at 2026-12-19T10:0${index % 10}:00Z after ${each}ms`,
        })),
      );

      expect(found).toHaveLength(1);
      expect(found[0]?.errors).toBe(numbers.length);
    },
  ),
);
