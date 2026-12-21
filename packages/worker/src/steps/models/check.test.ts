/**
 * How the `model-check` step reports a git failure while reading the files
 * that name models: over the real Checkouts pointed at a remote that can't be
 * reached, so git fails for a reason that will pass, it's the step's own
 * transient failure (not drift's, whose helpers it borrows).
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { OpenCode } from "@upkeep/opencode-client/Client";
import { StepCall, type StepContext } from "@upkeep/api/steps";
import { layer as runsLayer, start } from "@upkeep/server/runs/testing";
import { Effect, Layer, ManagedRuntime, Result } from "effect";
import { HttpClient } from "effect/http";
import { layer as checkoutsLayer } from "../../checkouts/Checkouts.ts";
import { layerAmbient } from "../../checkouts/GitAuth.ts";
import { removeRoot, tempRoot } from "../../checkouts/testing.ts";
import { layerOf as configLayer } from "../../runtime/Config.ts";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a plain fixture that builds the run a step sees, not a service constructor
import { claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { layer as stepStateLayer } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { check } from "./index.ts";

const input = StepCall.cases["model-check"].make({});

/** OpenCode serving one model, in place of the machine's own. */
const serving = Layer.effect(
  OpenCode,
  Effect.map(OpenCode, (none) =>
    OpenCode.of({
      ...none,
      catalog: () =>
        Effect.succeed([{ providerID: "acme", modelID: "model-1" }]),
    }),
  ),
).pipe(Layer.provide(OpenCode.layerNone));

/** A network that's never reached: the check fails on the files before it reads a ranking. */
const offline = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("The test reached the network")),
);

test("a git failure that will pass fails model-check, not drift, and is transient", async () => {
  const root = tempRoot();

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      stepStateLayer.pipe(
        Layer.provideMerge(runLogLayer),
        Layer.provideMerge(runsLayer()),
      ),
      checkoutsLayer({
        mirrors: `${root}/mirrors`,
        worktrees: `${root}/worktrees`,
        remote: "http://127.0.0.1:1/{repo}.git",
      }).pipe(Layer.provide(layerAmbient), Layer.provide(BunServices.layer)),
      configLayer({
        settings: {
          "model-check": {
            inventory: [
              { repo: "acme/models", path: "models.json", kind: "opencode" },
            ],
          },
        },
      }),
      serving,
      offline,
      BunServices.layer,
    ),
  );

  try {
    const claimed = claimedRun({
      id: "run_1",
      automation: "model-check",
      steps: [input],
      leaseUntil: start,
    });

    const current = makeCurrent(claimed, "model-check");

    const context: StepContext = {
      run: claimed.id,
      automation: claimed.automation,
      coordinator: claimed.coordinator,
      machine: current.machine,
      bindings: {},
      hold: false,
    };

    const result = await runtime.runPromise(
      Effect.result(check(input, context)).pipe(
        Effect.provideService(CurrentRun, current),
      ),
    );

    expect(Result.isFailure(result)).toBe(true);

    if (Result.isFailure(result)) {
      expect(result.failure.step).toBe("model-check");
      expect(result.failure.transient).toBe(true);
    }
  } finally {
    await runtime.dispose();
    removeRoot(root);
  }
});
