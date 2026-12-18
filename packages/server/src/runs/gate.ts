/**
 * The gate, a pure module: whether a firing becomes a run. Every way of
 * queueing goes through it, by hand included, so a disabled or parked
 * automation is refused on every path and an echo of Upkeep's own push never
 * queues. Named here for the Runs part (S7) to implement and property-test.
 * A firing whose steps `bind` can't fill is refused `unbound` before it
 * reaches the gate.
 *
 * In order: off, then parked, then an own push are refused; a firing its
 * coalescing key matches an open run merges into it (per head SHA, per
 * release burst), before any deferring, so a night of events makes one
 * deferred run per key; a time the definition's `when` doesn't allow is
 * deferred to the next one it does (fixes may run overnight, reads wait); a
 * release burst waits to gather; then backoff defers an automation that
 * keeps failing or firing; anything else is queued. By hand and Try it are
 * never merged, deferred or backed off: he's there.
 */
import type { Automation } from "@upkeep/api/automations/Schema";
import type { RunId } from "@upkeep/api/ids";
import type { Fired, GateDecision, Park, Run } from "@upkeep/api/runs/Schema";
import type { DateTime } from "effect";
import type { WorkTime } from "./schedule.ts";

export interface GateInput {
  readonly automation: Automation;
  readonly fired: Fired;
  readonly parks: ReadonlyArray<Park>;
  /** Open runs of this automation, for coalescing. */
  readonly open: ReadonlyArray<Run>;
  /** Runs Upkeep made that pushed, for telling its own echoes apart. */
  readonly pushedBy: ReadonlySet<RunId>;
  /** This automation's consecutive latest failures, newest first, for backoff. */
  readonly failures: ReadonlyArray<DateTime.Utc>;
  /** When this automation's runs were queued in the last hour, for backoff. */
  readonly queuedLastHour: ReadonlyArray<DateTime.Utc>;
  readonly now: DateTime.Utc;
  readonly workTime: WorkTime;
}

export type Gate = (input: GateInput) => GateDecision;
