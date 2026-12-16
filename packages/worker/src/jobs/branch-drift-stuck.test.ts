/**
 * A branch that stays stuck is flagged again once a day: never more often,
 * and never left quiet for longer than a day and one run's gap.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { whenStuck } from "./branch-drift";

const hour = 60 * 60 * 1000;
const day = 24 * hour;

const runTimes = (gaps: ReadonlyArray<number>) =>
  gaps.reduce<Array<number>>(
    (times, gap) => [...times, (times.at(-1) ?? 0) + gap * hour],
    [],
  );

const spaced = (raised: ReadonlyArray<number>, maxGap: number) => {
  for (const [i, at] of raised.entries()) {
    const before = raised[i - 1];

    if (before === undefined) continue;
    expect(at - before).toBeGreaterThanOrEqual(day);
    expect(at - before).toBeLessThanOrEqual(day + maxGap * hour);
  }
};

const gaps = gen.array(gen.int({ min: 1, max: 30 }), {
  minLength: 1,
  maxLength: 60,
});

propTest(
  "a branch left in Upkeep's worktree is retried, and flagged, once a day",
  property(gaps, (between) => {
    // Left, and flagged, at time 0; every retry fails and leaves a new one
    let since = 0;
    const raised = [0];

    for (const now of runTimes(between))
      if (whenStuck({ in: "worktree", since }, now) === "retry") {
        since = now;
        raised.push(now);
      }

    spaced(raised, Math.max(...between));
  }),
);

propTest(
  "a branch part way through rebasing in a checkout is flagged once a day",
  property(gaps, (between) => {
    let flagged: number | undefined;
    const raised: Array<number> = [];

    for (const now of runTimes(between)) {
      const what = whenStuck({ in: "checkout", flagged }, now);

      expect(what).not.toBe("retry");

      if (what === "raise") {
        flagged = now;
        raised.push(now);
      }
    }

    expect(raised.length).toBeGreaterThan(0);
    spaced(raised, Math.max(...between));
  }),
);
