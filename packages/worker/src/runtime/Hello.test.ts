/**
 * The hello against a server that refuses it: a protocol the server doesn't
 * speak, or a token that names another machine, leaves the worker claiming
 * nothing, but with the link still open so the server can ask it to describe
 * itself.
 */
import { StepCall } from "@upkeep/api/steps";
import { expect, test } from "bun:test";
import { Exit } from "effect";
import { queueRun, startHarness } from "./harness.ts";
import type { Sim } from "./simserver.ts";
import { registerSteps } from "./Steps.ts";

const refusedBy = async (refuse: Sim["refuse"]) => {
  const harness = await startHarness(registerSteps([]), (sim) => {
    sim.refuse = refuse;
    queueRun(sim, "run_1", [StepCall.cases.noop.make({})]);
  });

  try {
    await harness.settle();
    await harness.tick(3);

    const server = harness.server();

    const described =
      server === null ? null : await harness.run(server["worker.describe"]());

    return {
      linked: server !== null,
      describes: described !== null && Exit.isSuccess(described),
      claims: harness.sim.claims.length,
      runs: harness.sim.runs.map((found) => found.state),
    };
  } finally {
    await harness.close();
  }
};

test("a protocol the server doesn't speak leaves the worker linked and claiming nothing", async () => {
  expect(await refusedBy("protocol")).toEqual({
    linked: true,
    describes: true,
    claims: 0,
    runs: ["queued"],
  });
});

test("a token that names another machine leaves the worker linked and claiming nothing", async () => {
  expect(await refusedBy("machine")).toEqual({
    linked: true,
    describes: true,
    claims: 0,
    runs: ["queued"],
  });
});

test("a server that accepts the hello gets its claims", async () => {
  const harness = await startHarness(registerSteps([]), (sim) => {
    queueRun(sim, "run_1", [StepCall.cases.noop.make({})]);
  });

  try {
    await harness.settle();
    await harness.tick(3);

    expect(harness.sim.claims.length).toBeGreaterThan(0);
  } finally {
    await harness.close();
  }
});
