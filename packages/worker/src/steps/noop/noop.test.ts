/**
 * The `noop` step against the real executor over the stand-in server: its
 * check finds nothing, so the run ends `nothing` after one start and one end
 * report, and no session is asked for.
 */
import { AutomationId, CoordinatorId, MachineId, RunId } from "@upkeep/api/ids";
import { StepCall } from "@upkeep/api/steps";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { queueRun, startHarness } from "../../runtime/harness.ts";
import { registerSteps } from "../../runtime/Steps.ts";
import { step } from "./index.ts";

test("noop's check finds nothing", async () => {
  const input = StepCall.cases.noop.make({});

  const found = await Effect.runPromise(
    step.check(input, {
      run: RunId.make("run_1"),
      automation: AutomationId.make("selftest"),
      coordinator: CoordinatorId.make("upkeep"),
      machine: MachineId.make("worker-a"),
      bindings: {},
      hold: false,
    }),
  );

  expect(found).toEqual([]);
});

test("a run of noop ends nothing, with no session started", async () => {
  const harness = await startHarness(registerSteps([step]));

  try {
    queueRun(harness.sim, "run_1", [StepCall.cases.noop.make({})]);

    await harness.settle();
    await harness.tick(2);

    expect({
      progress: harness.sim.progress.map((entry) => entry.key),
      finishes: harness.sim.finishes.map((entry) => entry.result),
    }).toEqual({
      progress: ["run_1:1:0:start", "run_1:1:0:end"],
      finishes: ["nothing"],
    });
  } finally {
    await harness.close();
  }
});
