/**
 * The runs on this worker whose agent needs root and the user's services:
 * those of an automation with a `machine-stages` step. Their sessions are
 * marked `machineCare`, so the plugin doesn't run their commands in bubblewrap.
 * Kept here as `sessions.start` carries only the run's id, and the run asks
 * for its session on its own machine. A run it doesn't know isn't one.
 */
import type { RunId } from "@upkeep/api/ids";
import type { Run } from "@upkeep/api/runs/Schema";
import { Predicate } from "effect";

const runs = new Set<RunId>();

export const noteRun = (run: Pick<Run, "id" | "steps">) => {
  if (run.steps.some((step) => Predicate.isTagged(step, "machine-stages")))
    runs.add(run.id);
};

export const isMachineCare = (run: RunId | undefined) =>
  run !== undefined && runs.has(run);
