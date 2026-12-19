/**
 * Which triage issues are chosen, as properties: an issue passed on is never a
 * finding again unless it regressed after, never more than five findings, an
 * issue without one of the wanted labels is never chosen, and only new or
 * regressed issues are, newest first.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { maxFindings, select, type Issue, type Passed } from "./select.ts";

const states = ["new", "regressed", "ongoing", "quiet", "resolved", "muted"];

const issue = gen.record({
  state: gen.constantFrom(...states),
  label: gen.constantFrom("worth", "noise", "other", "none"),
  lastSeen: gen.int({ min: 1, max: 20 }),
  passed: gen.constantFrom("never", "before", "same", "after"),
});

const issues = gen.array(issue, { minLength: 0, maxLength: 14 });

const wanted = gen.constantFrom<ReadonlyArray<string>>(
  ["worth"],
  ["worth", "other"],
  ["noise"],
);

propTest(
  "choices are new or regressed, wanted, fresh and at most five, newest first",
  property(issues, wanted, (made, want, cx) => {
    const all = made.map((each, index): Issue => ({
      id: `i${index}`,
      state: each.state,
      lastSeen: each.lastSeen,
      ...(each.label !== "none" && { label: each.label }),
    }));

    const passed = new Map<string, Passed>();

    for (const [index, each] of made.entries()) {
      const offsets = { before: -1, same: 0, after: 1 };

      if (each.passed !== "never")
        passed.set(`i${index}`, {
          lastSeen: each.lastSeen + offsets[each.passed],
        });
    }

    const chosen = select({ issues: all, labels: want, passed });

    cx.collect(chosen.length === 0 ? "none" : "some");

    expect(chosen.length).toBeLessThanOrEqual(maxFindings);

    for (const each of chosen) {
      expect(["new", "regressed"]).toContain(each.state);
      expect(each.label !== undefined && want.includes(each.label)).toBe(true);

      const before = passed.get(each.id);

      expect(
        before === undefined ||
          (each.state === "regressed" && each.lastSeen > before.lastSeen),
      ).toBe(true);
    }

    const seen = chosen.map((each) => each.lastSeen);

    expect(seen).toEqual(seen.toSorted((a, b) => b - a));

    const eligible = all.filter((each) => {
      const before = passed.get(each.id);

      return (
        (each.state === "new" || each.state === "regressed") &&
        each.label !== undefined &&
        want.includes(each.label) &&
        (before === undefined ||
          (each.state === "regressed" && each.lastSeen > before.lastSeen))
      );
    });

    expect(chosen.length).toBe(Math.min(eligible.length, maxFindings));
  }),
);

propTest(
  "an issue passed on is not chosen again once the passed state is what it was",
  property(issues, (made) => {
    const all = made.map((each, index): Issue => ({
      id: `i${index}`,
      state: each.state,
      lastSeen: each.lastSeen,
      label: "worth",
    }));

    const first = select({ issues: all, labels: ["worth"], passed: new Map() });

    const passed = new Map<string, Passed>();

    for (const each of first) passed.set(each.id, { lastSeen: each.lastSeen });

    const again = select({ issues: all, labels: ["worth"], passed });
    const firstIds = new Set(first.map((each) => each.id));

    for (const each of again) expect(firstIds.has(each.id)).toBe(false);
  }),
);
