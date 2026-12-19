/**
 * What the `skills` step's `act` does under `hold` in `changes` mode, over
 * the real Held, Runs and StepState: only clean imports are held for him, a
 * run with reviews alone holds nothing, and a review is never held with them,
 * so it still goes on to the agent step.
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Service as Held } from "@upkeep/api/held/Service";
import {
  isBound,
  StepCall,
  type Finding,
  type StepContext,
  type StepInput,
} from "@upkeep/api/steps";
import { layer as runsLayer, start } from "@upkeep/server/runs/testing";
import { Effect, Layer, ManagedRuntime, Predicate } from "effect";
import {
  layer as checkoutsLayer,
  removeRoot,
  tempRoot,
} from "../../checkouts/testing.ts";
import { layerOf as configLayer } from "../../runtime/Config.ts";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a plain fixture that builds the run a step sees, not a service constructor
import { claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { layer as stepStateLayer } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { encodeChange } from "./changes.ts";
import { step } from "./index.ts";

const input = (): StepInput<"skills"> => {
  const call = StepCall.cases.skills.make({ mode: "changes" });

  if (!isBound(call) || !Predicate.isTagged(call, "skills"))
    throw new Error("The skills step didn't bind");

  return call;
};

const importing: Finding = {
  key: "skills:import:a",
  kind: "import",
  summary: "Import a",
  data: encodeChange({ kind: "import", skills: ["a"], reason: "clean" }),
};

const reviewing: Finding = {
  key: "skills:review:b",
  kind: "review",
  summary: "Review b",
  data: encodeChange({
    kind: "review",
    skills: ["b"],
    work: "review",
    reason: "a release",
  }),
};

/** Runs `act` held over the real services, and what is open in Held after. */
const held = async (findings: ReadonlyArray<Finding>) => {
  const root = tempRoot();

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      stepStateLayer.pipe(
        Layer.provideMerge(runLogLayer),
        Layer.provideMerge(runsLayer()),
      ),
      checkoutsLayer(root),
      configLayer(),
      BunServices.layer,
    ),
  );

  try {
    const claimed = claimedRun({
      id: "run_1",
      automation: "skill-changes",
      steps: [input()],
      leaseUntil: start,
      hold: true,
    });

    const current = makeCurrent(claimed, "skills");

    const context: StepContext = {
      run: claimed.id,
      automation: claimed.automation,
      coordinator: claimed.coordinator,
      machine: current.machine,
      bindings: {},
      hold: true,
    };

    return await runtime.runPromise(
      Effect.gen(function* () {
        const result = yield* step
          .act(findings, input(), context)
          .pipe(Effect.provideService(CurrentRun, current));

        const open = yield* (yield* Held).list({ states: ["open"] });

        return { result, open };
      }),
    );
  } finally {
    await runtime.dispose();
    removeRoot(root);
  }
};

test("a held run with only reviews holds nothing and passes them on", async () => {
  const { result, open } = await held([reviewing]);

  expect(open).toEqual([]);
  expect(result.outcome).toBe("done");
  expect(result.outputs).toEqual([]);
  expect(result.findings).toEqual([reviewing]);
});

test("a held run holds the imports alone, and the reviews carry on", async () => {
  const { result, open } = await held([importing, reviewing]);

  expect(open).toHaveLength(1);
  expect(open[0]?.summary).toBe("Import a");
  expect(result.outcome).toBe("held");
  expect(result.outputs).toHaveLength(1);
  expect(result.findings).toEqual([reviewing]);
});

test("a held run with only imports passes nothing on to the agent", async () => {
  const { result, open } = await held([importing]);

  expect(open).toHaveLength(1);
  expect(result.outcome).toBe("held");
  expect(result.findings).toEqual([]);
});
