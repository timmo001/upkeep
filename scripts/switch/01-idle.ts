/**
 * Step 1: confirm idle. Herdr and the agent lists are idle and no run is
 * running, as the private `idle` command says by exiting 0. There is nothing
 * to do to make it so: the step stops the cut and says what to wait for.
 */
import { type Step, StepFailed, isDone, notDone, unasked } from "./step.ts";

export const idle: Step = {
  id: "01-idle",
  title: "Confirm Herdr, the agent lists and the runs are idle",
  check: async (ctx) => {
    const asked = await ctx.probe(ctx.command("idle"));

    if (asked === undefined) return unasked;

    return asked.code === 0
      ? isDone("nothing is running")
      : notDone(`something is still running (exit ${asked.code})`);
  },
  action: async (ctx) => {
    if (ctx.dry) {
      ctx.say(
        "   (a live run stops here, and says so, when something is running)",
      );

      return;
    }

    throw new StepFailed(
      "Something is running. Let it finish or stop it, then run the runbook again",
    );
  },
};
