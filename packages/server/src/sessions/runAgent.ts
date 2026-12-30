/**
 * A run's own agent is part of the run: the machine that has the run takes it
 * whether or not it takes sessions. An agent that can't be placed says why.
 */
import type { Machine, PlaceRequest } from "@upkeep/api/machines/Schema";
import type { Run } from "@upkeep/api/runs/Schema";
import type { StartSpec } from "@upkeep/api/sessions/Schema";

/** What a start is placed as: only the server's record of the run makes it the run's. */
export const placedAs = (
  spec: StartSpec,
  run: Run | undefined,
): PlaceRequest["kind"] =>
  spec.role !== "coordinator" &&
  spec.machine !== undefined &&
  run?.state === "running" &&
  run.lease?.machine === spec.machine
    ? "run"
    : "session";

/** Why the machine a run's agent names can't take it, for whoever reads the run's Log. */
export const whyNot = (
  kind: PlaceRequest["kind"],
  spec: StartSpec,
  machine: Machine | undefined,
): string | undefined => {
  const reason =
    machine?.connected !== true
      ? "it isn't connected"
      : kind === "run" && !machine.placement.takesRuns
        ? "it takes no runs"
        : kind === "session" && !machine.placement.takesSessions
          ? "it takes no sessions"
          : spec.runner !== undefined &&
              !machine.capabilities.runners.includes(spec.runner)
            ? `it has no ${spec.runner === "headless" ? "OpenCode" : "Herdr"}`
            : undefined;

  return reason === undefined
    ? undefined
    : `${machine?.name ?? spec.machine} can't run the agent: ${reason}`;
};
