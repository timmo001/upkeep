/**
 * What a step sees of the worker handing its run back, for a restart. The
 * executor provides one per run. A step that can pick up where it was (an
 * agent run, which leaves its session running and its worktree kept) checks
 * `requested` as it is stopped, leaves its work as it is and says so with
 * `leftWork`, which pins the run to this machine; any other step is simply
 * stopped. Without an executor, as in a step's own tests, nothing is ever
 * requested.
 */
import { Context, Effect } from "effect";

export interface HandBackState {
  /** Whether the worker is handing this run back; set before the step is stopped. */
  readonly requested: Effect.Effect<boolean>;
  /** The step leaves work here that the run's next attempt picks up, so only this machine may claim it. */
  readonly leftWork: Effect.Effect<void>;
}

export const HandBack = Context.Reference<HandBackState>(
  "@upkeep/worker/runtime/HandBack",
  {
    defaultValue: () => ({
      requested: Effect.succeed(false),
      leftWork: Effect.void,
    }),
  },
);
