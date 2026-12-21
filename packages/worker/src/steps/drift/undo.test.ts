/**
 * Undoing a drift landing over real git (a bare `file://` origin, Checkouts'
 * mirror and worktree) and the real Log and StepState: the branch goes back to
 * the tip it had before the landing and drift is told to leave it alone, and
 * when the branch has moved since the landing nothing is pushed or parked.
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Service as Log } from "@upkeep/api/log/Service";
import type { StepContext } from "@upkeep/api/steps";
import {
  Fixture,
  definitionOf,
  layer as runsLayer,
  start,
} from "@upkeep/server/runs/testing";
import { Effect, Layer, ManagedRuntime, Option } from "effect";
import {
  layer as checkoutsLayer,
  outsidePush,
  removeRoot,
  repoSlug,
  seedOrigin,
  tempRoot,
  tipOn,
} from "../../checkouts/testing.ts";
import { layerOf as configLayer } from "../../runtime/Config.ts";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a plain fixture that builds the run a step sees, not a service constructor
import { claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { layer as stepStateLayer, StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import * as Branches from "./branches.ts";
import { handle } from "./undo.ts";

const repo = repoSlug("acme/b");

/** Asks drift to undo `feat`'s landing, which made `newTip` over `oldTip`, and what that left behind. */
const undone = async (
  setup: (root: string) => { oldTip: string; newTip: string },
  hold = false,
) => {
  const root = tempRoot();

  seedOrigin(root, repo);

  const { oldTip, newTip } = setup(root);

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      stepStateLayer.pipe(
        Layer.provideMerge(runLogLayer),
        Layer.provideMerge(runsLayer()),
      ),
      checkoutsLayer(root),
      configLayer({
        checkouts: {
          mirrors: `${root}/mirrors`,
          worktrees: `${root}/worktrees`,
          remote: `file://${root}/origins/{repo}.git`,
        },
      }),
      BunServices.layer,
    ),
  );

  try {
    await runtime.runPromise(
      Effect.flatMap(Fixture, (fixture) =>
        fixture.put(definitionOf({ id: "drift" })),
      ),
    );

    const claimed = claimedRun({
      id: "run_1",
      automation: "drift",
      steps: [],
      leaseUntil: start,
      hold,
    });

    const current = makeCurrent(claimed, "drift");

    const context: StepContext = {
      run: claimed.id,
      automation: claimed.automation,
      coordinator: claimed.coordinator,
      machine: current.machine,
      bindings: { repo },
      hold,
    };

    return await runtime.runPromise(
      Effect.gen(function* () {
        yield* handle(
          repo,
          { undo: { branch: "feat", parent: "main", oldTip, newTip } },
          context,
        );
        const state = yield* StepState;
        const log = yield* Log;

        return {
          oldTip,
          feat: tipOn(root, repo, "feat"),
          main: tipOn(root, repo, "main"),
          parked: Option.getOrUndefined(
            yield* state.get(`branch/${repo}`, Branches.BranchesState),
          )?.["feat"],
          rows: (yield* log.read({
            run: claimed.id,
            notableOnly: true,
            limit: 10,
          })).entries.map((each) => each.text),
        };
      }).pipe(Effect.provideService(CurrentRun, current)),
    );
  } finally {
    await runtime.dispose();
    removeRoot(root);
  }
};

test("undoing a landing puts the old tip back and parks the branch until its parent moves", async () => {
  const seen = await undone((root) => ({
    oldTip: outsidePush(root, repo, "feat", "a.txt", "a\n", "Own"),
    newTip: outsidePush(root, repo, "feat", "b.txt", "b\n", "Landed"),
  }));

  expect(seen.feat).toBe(seen.oldTip);
  expect(seen.rows).toHaveLength(1);
  expect(seen.rows[0]).toContain("Undone.");
  expect(seen.rows[0]).toContain(
    "Drift leaves this branch alone until main moves again.",
  );
  expect(seen.parked?.undone?.parentTip).toBe(seen.main ?? "");
});

test("an undo refuses when the branch has moved since the landing, pushes nothing and parks nothing", async () => {
  let moved = "";

  const seen = await undone((root) => {
    const oldTip = outsidePush(root, repo, "feat", "a.txt", "a\n", "Own");
    const newTip = outsidePush(root, repo, "feat", "b.txt", "b\n", "Landed");

    moved = outsidePush(root, repo, "feat", "c.txt", "c\n", "Pushed since");

    return { oldTip, newTip };
  });

  expect(seen.feat).toBe(moved);
  expect(seen.rows).toHaveLength(1);
  expect(seen.rows[0]).toContain("Undo refused");
  expect(seen.parked).toBeUndefined();
});
