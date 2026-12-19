/**
 * Every reason a worker drains for exits `upkeep worker` with the code the
 * unit restarts on: a self-update drain once exited 0, and left it dead.
 */
import { expect, test } from "bun:test";
import { drainedExitCode, exitCodeFor } from "./drain.ts";

test("a worker drained for any reason exits with the code the unit restarts on", () => {
  const reasons = Object.keys(exitCodeFor);

  expect(reasons.toSorted()).toEqual(["hangup", "update"]);
  expect(Object.values(exitCodeFor)).toEqual([
    drainedExitCode,
    drainedExitCode,
  ]);
  expect(drainedExitCode).toBe(75);
});
