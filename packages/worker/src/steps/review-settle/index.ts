/**
 * The `review-settle` step: lands, sends back or drops a review item once it's
 * answered. The contract is in place and the step isn't built yet.
 */
import { defineStep, StepFailed } from "@upkeep/api/steps";
import { Effect } from "effect";

const notBuilt = new StepFailed({
  step: "review-settle",
  message: "not built yet: review-settle",
  transient: false,
});

// release-17: Part A
export const step = defineStep<"review-settle", never>({
  id: "review-settle",
  check: () => Effect.fail(notBuilt),
  act: () => Effect.fail(notBuilt),
});
