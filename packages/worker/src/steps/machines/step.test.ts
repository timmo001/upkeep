/**
 * What the `machine-stages` step refuses before it runs anything: a stage or a
 * machine that isn't a plain name fails the step for good (not transient) in
 * `check` and in `act`, and nothing is spawned. A configured command that
 * would leave a mark if it ran stands in for the program.
 */
import { BunServices } from "@effect/platform-bun";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  StepCall,
  StepFailed,
  type StepContext,
  type StepInput,
} from "@upkeep/api/steps";
import { layer as logLayer } from "@upkeep/server/log/testing";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer } from "effect";
import { layerOf } from "../../runtime/Config.ts";
import {
  automationId,
  claimedRun,
  coordinatorId,
  machineId,
  makeCurrent,
  runId,
} from "../../runtime/fixtures.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { step } from "./index.ts";

const input = (stage: string): StepInput<"machine-stages"> =>
  StepCall.cases["machine-stages"].make({ stage });

const context = (machine: string): StepContext => ({
  run: runId("run_1"),
  automation: automationId("machines"),
  coordinator: coordinatorId("upkeep"),
  machine: machineId(machine),
  bindings: {},
  hold: false,
});

const current = makeCurrent(
  claimedRun({ id: "run_1", automation: "machines", leaseUntil: 0 }),
  "machine-stages",
);

/** What `check` and `act` do with this stage and machine, and whether a command ran. */
const attempt = (stage: string, machine: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const marker = `${dir}/ran`;
    const here = context(machine);

    // a command that leaves a mark if the step ever spawns it
    const layers = Layer.mergeAll(
      layerOf({ settings: { machines: { command: ["touch", marker] } } }),
      runLogLayer,
      logLayer(),
      BunServices.layer,
    );

    const refusals = Effect.gen(function* () {
      const checked = yield* Effect.flip(step.check(input(stage), here));
      const acted = yield* Effect.flip(step.act([], input(stage), here));

      return { checked, acted };
    }).pipe(Effect.provide(layers), Effect.provideService(CurrentRun, current));

    return { ...(yield* refusals), spawned: yield* fs.exists(marker) };
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer));

const refusedForGood = async (stage: string, machine: string) => {
  const result = await Effect.runPromise(attempt(stage, machine));

  expect(result.checked).toBeInstanceOf(StepFailed);
  expect(result.checked.transient).toBe(false);
  expect(result.acted).toBeInstanceOf(StepFailed);
  expect(result.acted.transient).toBe(false);
  expect(result.spawned).toBe(false);
};

const unsafe = gen.constantFrom(";", "|", "&&", "$(touch x)", "`id`", " ", "/");

propTest(
  "a stage with shell metacharacters fails check and act and spawns nothing",
  { maxRuns: 30, timeout: 20_000 },
  property(unsafe, async (bad) => {
    await refusedForGood(`first-party${bad}x`, "worker-a");
  }),
);

test("an option-looking or placeholder stage is refused too", async () => {
  for (const stage of ["--help", "{machine}", "../up"])
    await refusedForGood(stage, "worker-a");
});
