/**
 * When a worker asked to drain does, and what each ask logs. The first ask,
 * such as an upgrade's SIGHUP, sets when it drains: straight away, or once
 * the worker has been up `drainAfter` when it started more recently. Later
 * asks don't move that, but each says when it'll drain, so one while it's
 * held doesn't look ignored.
 */
import { Duration } from "effect";

/** When a drain first asked for at `askedAt` starts, in epoch milliseconds. */
export const drainsAt = (
  drainAfter: Duration.Duration,
  upSince: number,
  askedAt: number,
) => Math.max(askedAt, upSince + Duration.toMillis(drainAfter));

/** What the first ask logs, or null when the worker drains straight away. */
export const heldNotice = (
  drainAfter: Duration.Duration,
  at: number,
  now: number,
): string | null =>
  at > now
    ? `Asked to drain, but this worker started less than ${Duration.format(drainAfter)} ago, so it drains in ${Duration.format(Duration.millis(at - now))}`
    : null;

/** What a later ask logs: when the held drain starts, or that it's under way. */
export const repeatNotice = (at: number, now: number): string =>
  at > now
    ? `Already draining: drains in ${Duration.format(Duration.millis(at - now))}`
    : "Already draining: finishing the runs in hand, then stopping";
