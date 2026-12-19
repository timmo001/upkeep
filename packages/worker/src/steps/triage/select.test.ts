/**
 * Which triage issues are chosen, as properties: only new or regressed issues
 * (and ongoing ones with many events on a sweep) with a wanted label or a
 * score of at least the threshold, never a noise-labelled one, never one
 * passed on unless it regressed after or one whose fix is open, never more
 * than five, newest first.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import {
  maxFindings,
  ongoingCount,
  select,
  worthThreshold,
  type Issue,
  type Passed,
} from "./select.ts";

const states = ["new", "regressed", "ongoing", "quiet", "resolved", "muted"];

const issue = gen.record({
  state: gen.constantFrom(...states),
  label: gen.constantFrom("worth", "noise", "other", "none"),
  worth: gen.constantFrom(undefined, 0.1, 0.79, 0.8, 0.95),
  count: gen.constantFrom(1, ongoingCount - 1, ongoingCount, 600),
  lastSeen: gen.int({ min: 1, max: 20 }),
  passed: gen.constantFrom("never", "before", "same", "after"),
  open: gen.bool(),
});

const issues = gen.array(issue, { minLength: 0, maxLength: 14 });

const wanted = gen.constantFrom<ReadonlyArray<string>>(
  ["worth"],
  ["worth", "other"],
  ["noise"],
);

interface Made {
  readonly state: string;
  readonly label: string;
  readonly worth: number | undefined;
  readonly count: number;
  readonly lastSeen: number;
  readonly passed: "never" | keyof typeof offsets;
  readonly open: boolean;
}

const offsets = { before: -1, same: 0, after: 1 };

const build = (made: ReadonlyArray<Made>) => {
  const all = made.map((each, index): Issue => ({
    id: `i${index}`,
    state: each.state,
    lastSeen: each.lastSeen,
    count: each.count,
    ...(each.label !== "none" && { label: each.label }),
    ...(each.worth !== undefined && { worth: each.worth }),
  }));

  const passed = new Map<string, Passed>();
  const open = new Set<string>();

  for (const [index, each] of made.entries()) {
    if (each.passed !== "never")
      passed.set(`i${index}`, {
        lastSeen: each.lastSeen + offsets[each.passed],
      });

    if (each.open) open.add(`i${index}`);
  }

  return { all, passed, open };
};

propTest(
  "choices are in a state, wanted by label or score, never noise, fresh, not open, at most five, newest first",
  property(issues, wanted, gen.bool(), (made, want, sweep, cx) => {
    const { all, passed, open } = build(made);
    const chosen = select({ issues: all, labels: want, passed, open, sweep });

    cx.collect(chosen.length === 0 ? "none" : "some");

    expect(chosen.length).toBeLessThanOrEqual(maxFindings);

    const eligible = (each: Issue) => {
      const before = passed.get(each.id);

      return (
        (each.state === "new" ||
          each.state === "regressed" ||
          (sweep && each.state === "ongoing" && each.count >= ongoingCount)) &&
        each.label !== "noise" &&
        ((each.label !== undefined && want.includes(each.label)) ||
          (each.worth !== undefined && each.worth >= worthThreshold)) &&
        !open.has(each.id) &&
        (before === undefined ||
          (each.state === "regressed" && each.lastSeen > before.lastSeen))
      );
    };

    for (const each of chosen) expect(eligible(each)).toBe(true);

    expect(chosen.length).toBe(
      Math.min(all.filter(eligible).length, maxFindings),
    );

    const seen = chosen.map((each) => each.lastSeen);

    expect(seen).toEqual(seen.toSorted((a, b) => b - a));
  }),
);

propTest(
  "an issue passed on is not chosen again once the passed state is what it was",
  property(issues, gen.bool(), (made, sweep) => {
    const all = made.map((each, index): Issue => ({
      id: `i${index}`,
      state: each.state,
      lastSeen: each.lastSeen,
      count: each.count,
      label: "worth",
    }));

    const args = { labels: ["worth"], open: new Set<string>(), sweep };

    const first = select({ issues: all, passed: new Map(), ...args });

    const passed = new Map<string, Passed>();

    for (const each of first) passed.set(each.id, { lastSeen: each.lastSeen });

    const again = select({ issues: all, passed, ...args });
    const firstIds = new Set(first.map((each) => each.id));

    for (const each of again) expect(firstIds.has(each.id)).toBe(false);
  }),
);

propTest(
  "ongoing issues are never chosen off a sweep",
  property(issues, (made) => {
    const { all, passed, open } = build(made);

    const chosen = select({
      issues: all,
      labels: ["worth"],
      passed,
      open,
      sweep: false,
    });

    for (const each of chosen) expect(each.state).not.toBe("ongoing");
  }),
);
