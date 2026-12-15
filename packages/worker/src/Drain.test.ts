/**
 * Tests what a worker asked to drain over and over logs: the first ask sets
 * when it drains, and each later one, during the hold or after, says when.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Duration } from "effect";
import { drainsAt, heldNotice, repeatNotice } from "./Drain";

const minute = 60_000;

propTest(
  "the first ask sets when a worker drains, and each later one says when",
  property(
    gen.int({ min: 1, max: 30 }),
    gen.int({ min: 0, max: 40 * minute }),
    gen.array(gen.int({ min: 0, max: 5 * minute }), {
      minLength: 1,
      maxLength: 8,
    }),
    (afterMinutes, firstAfterStart, gaps) => {
      const upSince = 1_000_000;
      const drainAfter = Duration.minutes(afterMinutes);

      // Each ask comes some time after the last, the first that long after start
      const asks = gaps.reduce<Array<number>>(
        (times, gap) => [
          ...times,
          (times.at(-1) ?? upSince + firstAfterStart) + gap,
        ],
        [],
      );

      const first = asks[0] ?? upSince;
      const held = upSince + afterMinutes * minute;

      // Worked out here, not by the code: held until it's been up long enough
      const at = first < held ? held : first;

      expect(drainsAt(drainAfter, upSince, first)).toBe(at);

      const lines = [
        heldNotice(drainAfter, at, first),
        ...asks.slice(1).map((now) => repeatNotice(at, now)),
      ];

      expect(lines[0]).toBe(
        first < held
          ? `Asked to drain, but this worker started less than ${afterMinutes}m ago, so it drains in ${Duration.format(Duration.millis(held - first))}`
          : null,
      );

      for (const [index, now] of asks.slice(1).entries())
        expect(lines[index + 1]).toBe(
          now < at
            ? `Already draining: drains in ${Duration.format(Duration.millis(at - now))}`
            : "Already draining: finishing the runs in hand, then stopping",
        );
    },
  ),
);
