/**
 * The watcher's spreading of listings as properties: a set that has to come
 * round every so many passes is taken a share per pass, every key is taken
 * within one round of the start and then once every period exactly, never
 * sooner, and no pass takes more than its share.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { due } from "./schedule.ts";

const pass = 30_000;

propTest(
  "every key is taken within a round and then once a period, in shares no larger than its part of a round",
  property(
    gen.int({ min: 1, max: 80 }),
    gen.int({ min: 2, max: 24 }),
    (size, period) => {
      const keys = Array.from({ length: size }, (_, n) => `k${n}`);
      const spread = period - 1;
      const share = Math.ceil(size / spread);
      const last = new Map<string, number>();
      const takes = new Map<string, Array<number>>();

      for (let n = 0; n < period * 4; n += 1) {
        const taken = due(keys, last, n * pass, period * pass, spread);

        expect(taken.length).toBeLessThanOrEqual(share);

        for (const key of taken) {
          last.set(key, n * pass);
          takes.set(key, [...(takes.get(key) ?? []), n]);
        }
      }

      for (const key of keys) {
        const at = takes.get(key) ?? [];

        expect(at.length).toBeGreaterThanOrEqual(3);
        expect(at[0]).toBeLessThan(spread);

        for (const [index, n] of at.entries())
          if (index > 0) expect(n - (at[index - 1] ?? 0)).toBe(period);
      }
    },
  ),
);
