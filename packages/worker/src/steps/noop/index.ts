/**
 * The `noop` step: a script check that finds nothing, so a run of it ends
 * `nothing` with no agent session started. `upkeep selftest` runs it, to prove
 * the server, the gate, a worker's channel and the log work together without
 * touching GitHub or an agent.
 */
import { defineStep, type Finding, type StepOutcome } from "@upkeep/api/steps";
import { Effect } from "effect";

const nothing: StepOutcome = {
  outcome: "nothing",
  summary: "Nothing to do",
  findings: [],
  outputs: [],
  agent: false,
};

export const step = defineStep<"noop", never>({
  id: "noop",
  check: () => Effect.succeed<ReadonlyArray<Finding>>([]),
  // The executor never calls it, as `check` finds nothing
  act: () => Effect.succeed(nothing),
});
