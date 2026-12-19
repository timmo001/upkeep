/**
 * What `upkeep worker` exits with once it has drained. `upkeep-worker.service`
 * (Restart=on-failure, RestartForceExitStatus=75) restarts on it, so every
 * reason a worker drains for, a self-update as much as a SIGHUP, has to
 * exit with it or the unit leaves the worker dead.
 */
import type { StopReason } from "@upkeep/worker";

export const drainedExitCode = 75;

export const exitCodeFor: Record<StopReason, number> = {
  update: drainedExitCode,
  hangup: drainedExitCode,
};
