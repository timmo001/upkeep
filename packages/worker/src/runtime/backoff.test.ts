/**
 * The runtime's waits as properties: a reconnect delay stays within ±20% of
 * 200 ms doubling to a 30 s cap, the sequence never shrinks before the cap, a
 * stable link starts it over, transient retries stop after two, and a
 * heartbeat stays between 5 and 30 seconds.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import {
  heartbeatDelay,
  nextAttempt,
  reconnectBackoff,
  reconnectCap,
  reconnectDelay,
  stableLink,
  transientDelay,
} from "./backoff.ts";

const jitter = gen.float64({ min: 0, max: 1 }).filter((value) => value < 1);

propTest(
  "every reconnect delay is within 160 ms and 36 s",
  property(gen.int({ min: 0, max: 40 }), jitter, (attempt, sample) => {
    const delay = reconnectDelay(attempt, sample);

    expect(delay).toBeGreaterThanOrEqual(160);
    expect(delay).toBeLessThanOrEqual(36_000);
  }),
);

propTest(
  "the delay before jitter never decreases and stops at the cap",
  property(gen.int({ min: 0, max: 40 }), (attempt) => {
    const now = reconnectBackoff(attempt);

    expect(reconnectBackoff(attempt + 1)).toBeGreaterThanOrEqual(now);
    expect(now).toBeLessThanOrEqual(reconnectCap);

    if (now < reconnectCap)
      expect(reconnectBackoff(attempt + 1)).toBe(
        Math.min(reconnectCap, now * 2),
      );
  }),
);

propTest(
  "a link up for a minute restarts the reconnect delay, a shorter one doesn't",
  property(
    gen.int({ min: 0, max: 20 }),
    gen.int({ min: 0, max: 120_000 }),
    (attempt, up) => {
      expect(nextAttempt(attempt, up)).toBe(up >= stableLink ? 0 : attempt + 1);
    },
  ),
);

propTest(
  "a transient failure is retried after 30 s, then 120 s, then not again",
  property(gen.int({ min: 0, max: 6 }), (retry) => {
    if (retry === 0) expect(transientDelay(retry)).toBe(30_000);
    else if (retry === 1) expect(transientDelay(retry)).toBe(120_000);
    else expect(transientDelay(retry)).toBeUndefined();
  }),
);

propTest(
  "a heartbeat is a third of what's left of the lease, between 5 and 30 seconds",
  property(gen.int({ min: -10_000, max: 200_000 }), (left) => {
    const delay = heartbeatDelay(1_000_000 + left, 1_000_000);

    expect(delay).toBeGreaterThanOrEqual(5_000);
    expect(delay).toBeLessThanOrEqual(30_000);

    if (left >= 15_000 && left <= 90_000) expect(delay).toBe(left / 3);
  }),
);
