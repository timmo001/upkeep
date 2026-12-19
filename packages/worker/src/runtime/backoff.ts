/**
 * Every wait the runtime makes, as pure functions of an attempt number, a
 * jitter sample or a time, so each can be checked without a clock: the
 * reconnect delay, the retry delays of a transient step failure, the
 * heartbeat interval and how long a finish is retried.
 */
const reconnectBase = 200;

/** The longest a reconnect waits, before jitter. */
export const reconnectCap = 30_000;

/** A link that stayed up this long starts the next reconnect from the bottom. */
export const stableLink = 60_000;

/** The delay before the dial after `attempt` failed or short-lived links: 200 ms, doubling to 30 s. */
export const reconnectBackoff = (attempt: number) =>
  Math.min(reconnectCap, reconnectBase * 2 ** attempt);

/** `reconnectBackoff` with ±20% jitter, from a sample in [0, 1). */
export const reconnectDelay = (attempt: number, jitter: number) =>
  Math.round(reconnectBackoff(attempt) * (0.8 + 0.4 * jitter));

/** The attempt number after a link that stayed up `upMillis`. */
export const nextAttempt = (attempt: number, upMillis: number) =>
  upMillis >= stableLink ? 0 : attempt + 1;

const transientDelays = [30_000, 120_000] as const;

/** The wait before retry number `retry` (from 0) of a transient step failure; none once both are spent. */
export const transientDelay = (retry: number): number | undefined =>
  transientDelays[retry];

/** How often a lease is renewed: a third of what's left of it, between 5 and 30 seconds. */
export const heartbeatDelay = (untilMillis: number, nowMillis: number) =>
  Math.max(5_000, Math.min(30_000, (untilMillis - nowMillis) / 3));

/** How long a finish that can't reach the server is retried, and how often. */
export const finishRetry = { every: 5_000, giveUp: 10 * 60_000 } as const;
