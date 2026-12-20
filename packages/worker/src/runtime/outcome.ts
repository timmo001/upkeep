/**
 * What a run's step outcomes add up to: the result `runs.finish` carries, and
 * whether an agent was started. Pure, so the precedence is checked over every
 * generated list.
 */
import type { Finished } from "@upkeep/api/runs/Schema";
import type { StepOutcome } from "@upkeep/api/steps";

export type Result = Finished["result"];

/** Why a run was stopped before its steps ended: asked to by hand, or cut by a worker that's going. */
export type Stopped = "cancelled" | "interrupted";

/**
 * Cancelled or interrupted when it was stopped; else failed if any step
 * failed; else held if any held; else done if any did; else nothing, which is
 * also what no steps are.
 */
export const resultOf = (
  outcomes: ReadonlyArray<Pick<StepOutcome, "outcome">>,
  stopped: Stopped | undefined,
): Result => {
  if (stopped !== undefined) return stopped;

  const has = (outcome: StepOutcome["outcome"]) =>
    outcomes.some((step) => step.outcome === outcome);

  if (has("failed")) return "failed";

  if (has("held")) return "held";

  return has("done") ? "done" : "nothing";
};

/** Whether any step started an agent session. */
export const agentOf = (outcomes: ReadonlyArray<Pick<StepOutcome, "agent">>) =>
  outcomes.some((step) => step.agent);

const longest = 1_000;

/** Each step's `<id>: <summary>`, joined by `; `, cut to 1,000 characters with `…`. */
export const summaryOf = (
  steps: ReadonlyArray<{
    readonly id: string;
    readonly outcome: Pick<StepOutcome, "summary">;
  }>,
) => {
  const text = steps
    .map((step) => `${step.id}: ${step.outcome.summary}`)
    .join("; ");

  return text.length > longest ? `${text.slice(0, longest - 1)}…` : text;
};
