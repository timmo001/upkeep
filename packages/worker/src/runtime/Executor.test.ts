/**
 * The executor against the stand-in server: a step the run carries unbound,
 * or one this worker has no registration for, still reports `progress` end
 * after its start, so the server's step list doesn't show it forever running,
 * and the run finishes failed.
 */
import { StepCall } from "@upkeep/api/steps";
import { expect, test } from "bun:test";
import { startHarness, queueRun } from "./harness.ts";
import { registerSteps } from "./Steps.ts";

const failedStepReports = async (call: StepCall) => {
  const harness = await startHarness(registerSteps([]));

  try {
    queueRun(harness.sim, "run_1", [call]);

    await harness.settle();
    await harness.tick(2);

    return {
      progress: harness.sim.progress.map((entry) => entry.key),
      finishes: harness.sim.finishes.map((entry) => entry.result),
    };
  } finally {
    await harness.close();
  }
};

test("a step that came unbound reports its end", async () => {
  const seen = await failedStepReports(StepCall.cases.sync.make({}));

  expect(seen).toEqual({
    progress: ["run_1:1:0:start", "run_1:1:0:end"],
    finishes: ["failed"],
  });
});

test("a step this worker has no registration for reports its end", async () => {
  const seen = await failedStepReports(StepCall.cases.noop.make({}));

  expect(seen).toEqual({
    progress: ["run_1:1:0:start", "run_1:1:0:end"],
    finishes: ["failed"],
  });
});
