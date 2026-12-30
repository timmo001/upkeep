/**
 * The stuck scripts this worker is stopping, so a run waiting for its agent to
 * go quiet knows the quiet was Upkeep's own doing.
 */
import { Context, type Deferred } from "effect";

export interface StuckStop {
  /** The second time, when the agent isn't asked to carry on. */
  readonly again: boolean;
  /** What was stuck, and how long it had run. */
  readonly reason: string;
  /** Done once the session has been told. */
  readonly told: Deferred.Deferred<void>;
}

const stopped = new Map<string, StuckStop>();

/** By session, until whoever waits on it has read it. */
export const StuckStops = Context.Reference<Map<string, StuckStop>>(
  "@upkeep/worker/agents/runners/StuckStops",
  { defaultValue: () => stopped },
);
