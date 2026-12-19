/**
 * The `deps` step end to end over a real git origin on `file://`, Held's and
 * Checks' real `layerSql`, W3's `CheckRunner` and an npm registry in memory:
 * what a check finds, what an act pushes, a release whose checks fail that is
 * kept for an agent and never pushed, and a held push that changes nothing.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- fixtures need synchronous real files, outside the step under test */
import { rmSync } from "node:fs";
import { expect, test } from "bun:test";
import { Service as Held } from "@upkeep/api/held/Service";
import { Effect, ManagedRuntime, Random } from "effect";
import type { Finding, StepOutcome } from "@upkeep/api/steps";
import { messagesOn, sh, tempRoot, tipOn } from "../../checkouts/testing.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { step } from "./index.ts";
import {
  badPatch,
  context,
  current,
  input,
  newHttp,
  newRegistry,
  repo,
  seed,
  stepLayer,
  type Counters,
  type Pushes,
  type Recording,
} from "./testing.ts";
import { originOf } from "../../checkouts/testing.ts";

const open = () => {
  const root = tempRoot();
  const registry = newRegistry();
  const counters: Counters = { requests: 0 };
  const recording: Recording = { lines: [] };
  const pushes: Pushes = { landed: 0, asked: 0, race: false, root };

  seed(root);

  const runtime = ManagedRuntime.make(
    stepLayer(root, newHttp(registry, counters), recording, pushes),
  );

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      ManagedRuntime.ManagedRuntime.Services<typeof runtime> | CurrentRun
    >,
    hold: boolean,
  ) =>
    runtime.runPromise(
      effect.pipe(
        Effect.provideService(CurrentRun, current(hold)),
        Random.withSeed("deps"),
      ),
    );

  return {
    root,
    registry,
    pushes,
    recording,
    runtime,
    check: () => run(step.check(input(), context(false)), false),
    act: (findings: ReadonlyArray<Finding>, hold: boolean) =>
      run(step.act(findings, input(), context(hold)), hold),
    held: () =>
      runtime.runPromise(
        Effect.flatMap(Held, (service) => service.list({ states: ["open"] })),
      ),
    manifest: () =>
      sh(root, [
        "--git-dir",
        originOf(root, repo),
        "show",
        "main:package.json",
      ]),
    close: async () => {
      await runtime.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const keys = (findings: ReadonlyArray<Finding>) =>
  findings.map((finding) => finding.key).toSorted();

const outcomeOf = (outcome: StepOutcome) => outcome.outcome;

test("a release is applied, pushed once, and a second check finds nothing", async () => {
  const world = open();

  try {
    world.registry.get("alpha")?.push("1.1.0");

    const found = await world.check();

    expect(found.map((finding) => finding.kind)).toEqual([
      "deps-group",
      "deps-group",
    ]);

    const outcome = await world.act(found, false);

    expect(outcomeOf(outcome)).toBe("done");
    expect(outcome.outputs.map((output) => output._tag)).toEqual(["Push"]);
    expect(world.pushes.landed).toBe(1);
    expect(world.manifest()).toContain('"alpha": "1.1.0"');
    expect(messagesOn(world.root, repo, "main").slice(0, 2)).toEqual([
      expect.stringContaining("Lock file maintenance"),
      expect.stringContaining("Update alpha"),
    ]);
    expect(await world.check()).toEqual([]);
  } finally {
    await world.close();
  }
}, 60_000);

test("a release whose checks fail is kept for an agent and never reaches the origin", async () => {
  const world = open();

  try {
    world.registry.get("beta")?.push(`1.2.${badPatch}`);

    const found = await world.check();
    const outcome = await world.act(found, false);

    expect(world.manifest()).not.toContain(`.${badPatch}"`);
    expect(outcome.findings.map((finding) => finding.kind)).toEqual([
      "deps-group",
    ]);
    expect(JSON.stringify(outcome.findings)).toContain("checks failed");
    expect(keys(await world.check())).toEqual(keys(outcome.findings));
  } finally {
    await world.close();
  }
}, 60_000);

test("under hold the origin is left as it is and the push is held once", async () => {
  const world = open();

  try {
    world.registry.get("gamma")?.push("1.1.0");

    const before = tipOn(world.root, repo, "main");
    const found = await world.check();
    const outcome = await world.act(found, true);
    const again = await world.act(found, true);

    expect(outcomeOf(outcome)).toBe("held");
    expect(outcomeOf(again)).toBe("held");
    expect(tipOn(world.root, repo, "main")).toBe(before);
    expect(world.pushes.landed).toBe(0);
    expect(await world.held()).toHaveLength(1);
  } finally {
    await world.close();
  }
}, 60_000);

test("a push that finds the branch moved is built again on the new tip, once", async () => {
  const world = open();

  try {
    world.registry.get("alpha")?.push("1.1.0");
    world.pushes.race = true;

    const found = await world.check();
    const outcome = await world.act(found, false);

    expect(outcomeOf(outcome)).toBe("done");
    expect(world.pushes.landed).toBe(1);
    expect(world.manifest()).toContain('"alpha": "1.1.0"');
    expect(messagesOn(world.root, repo, "main")).toContain("raced");
  } finally {
    await world.close();
  }
}, 60_000);
