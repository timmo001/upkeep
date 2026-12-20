/**
 * What the `skills` step's `act` does under `hold` in `changes` mode, over
 * the real Held, Runs and StepState: a run with reviews alone holds nothing,
 * and imports that were committed (building and running skill-maintenance
 * needs a real skills repository, so this holds the result of that) are held
 * as a review that carries their diff and answers only Approve or Drop.
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Service as Held } from "@upkeep/api/held/Service";
import type { ReviewDetail } from "@upkeep/api/held/Schema";
import { RepoSlug } from "@upkeep/api/ids";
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
import { holdChange, step } from "./index.ts";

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

const services = (root: string) =>
  Layer.mergeAll(
    stepStateLayer.pipe(
      Layer.provideMerge(runLogLayer),
      Layer.provideMerge(runsLayer()),
    ),
    checkoutsLayer(root),
    configLayer(),
    BunServices.layer,
  );

type Provided = Layer.Success<ReturnType<typeof services>>;

/** Runs `use` over the real services, and what is open in Held after. */
const over = async <A>(
  use: (
    context: StepContext,
  ) => Effect.Effect<A, unknown, Provided | CurrentRun>,
) => {
  const root = tempRoot();

  const runtime = ManagedRuntime.make(services(root));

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
        const result = yield* use(context).pipe(
          Effect.provideService(CurrentRun, current),
        );

        const held = yield* Held;
        const open = yield* held.list({ states: ["open"] });

        const details = yield* Effect.forEach(open, (each) =>
          held.detail({ held: each.id }),
        );

        return { result, open, details };
      }),
    );
  } finally {
    await runtime.dispose();
    removeRoot(root);
  }
};

const held = (findings: ReadonlyArray<Finding>) =>
  over((context) => step.act(findings, input(), context));

test("a held run with only reviews holds nothing and passes them on", async () => {
  const { result, open } = await held([reviewing]);

  expect(open).toEqual([]);
  expect(result.outcome).toBe("done");
  expect(result.outputs).toEqual([]);
  expect(result.findings).toEqual([reviewing]);
});

test("imports that were committed are held as a review with their diff and nothing else to answer but Approve and Drop", async () => {
  const detail: ReviewDetail = {
    repo: RepoSlug.make("acme/skills"),
    branch: "main",
    base: "0123456789abcdef0123456789abcdef01234567",
    commits: [
      { sha: "89abcdef0123456789abcdef0123456789abcdef", subject: "Update a" },
    ],
    patch:
      "diff --git a/skills.yml b/skills.yml\n--- a/skills.yml\n+++ b/skills.yml\n@@ -1 +1 @@\n-a: old\n+a: new\n",
    validateCmd: "mise run validate",
  };

  const { result, open, details } = await over((context) =>
    holdChange([importing], "Update a", detail, context),
  );

  expect(open).toHaveLength(1);
  expect(open[0]?.kind).toBe("review");
  expect(open[0]?.choices.map((each) => each.id)).toEqual(["approve", "drop"]);
  expect(details).toEqual([detail]);
  expect(result.outcome).toBe("held");
  expect(result.outputs).toHaveLength(1);
});
