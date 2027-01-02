/**
 * The sweep of part-started sessions over the real Runs and Log, and the real
 * OpenCode client: a closed run's session is ended, while an open run's, and
 * one of a run this server never had, are left working.
 */
import { Service as Runs } from "@upkeep/api/runs/Service";
import { Fired } from "@upkeep/api/runs/Schema";
import { AutomationId, MachineId } from "@upkeep/api/ids";
import {
  FakeOpenCode,
  layerClient,
  layerPlatform,
  register,
} from "@upkeep/opencode-client/testing";
import { definitionOf } from "@upkeep/server/runs/fixtures";
import { Fixture, layer as runsLayer } from "@upkeep/server/runs/testing";
import { expect, test } from "bun:test";
import { Effect, Layer, ManagedRuntime } from "effect";
import { removeRoot, tempRoot } from "../../checkouts/testing.ts";
import { sweep } from "./LeftStarts.ts";

test("only a closed run's part-started session is ended", async () => {
  const root = tempRoot();
  const fake = new FakeOpenCode();

  register(root);

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      runsLayer(),
      layerClient(fake).pipe(Layer.provideMerge(layerPlatform(root))),
    ),
  );

  const machine = MachineId.make("alpha");

  const queued = Effect.gen(function* () {
    const runs = yield* Runs;

    const { run } = yield* runs.queue({
      automation: AutomationId.make("noop"),
      fired: Fired.cases.ByHand.make({ by: "dashboard" }),
    });

    return run === undefined ? yield* Effect.die("not queued") : run.id;
  });

  try {
    const left = await runtime.runPromise(
      Effect.gen(function* () {
        const runs = yield* Runs;
        const fixture = yield* Fixture;

        yield* fixture.put(definitionOf({ id: "noop" }));
        yield* fixture.connect(machine);

        const closed = yield* queued;

        yield* runs.claim({ machine, lanes: 1 });
        yield* runs.finish({
          agent: false,
          key: "finish",
          run: closed,
          machine,
          result: "interrupted",
          summary: "",
          steps: [],
          outputs: [],
        });

        const open = yield* queued;

        const sessions = [closed, open, "run_elsewhere"].map((run) =>
          fake.seed({
            title: run,
            directory: root,
            metadata: { upkeep: { run, unfinished: true } },
          }),
        );

        yield* sweep;

        return sessions.map((session) => ({
          archived: session.archived,
          interrupted: fake.trail.includes(`interrupt ${session.id}`),
        }));
      }),
    );

    expect(left).toEqual([
      { archived: true, interrupted: true },
      { archived: false, interrupted: false },
      { archived: false, interrupted: false },
    ]);
  } finally {
    await runtime.dispose();
    removeRoot(root);
  }
});
