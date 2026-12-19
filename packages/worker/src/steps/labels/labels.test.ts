/**
 * Examples for the `labels` step over its stand-ins (`testing.ts`): what a
 * failing manifest, a repository the manifest doesn't know and a clean run
 * look like, and how `hold` is held. The model (`labels.tear.ts`) covers the
 * races.
 */
import { expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Service as Held } from "@upkeep/api/held/Service";
import { Output } from "@upkeep/api/steps";
import { layer as heldLayer } from "@upkeep/server/held/testing";
import { Effect, Layer, ManagedRuntime, Result } from "effect";
import { TestClock } from "effect/testing";
import { act, check } from "./index.ts";
import {
  context,
  hostLayer,
  initial,
  input,
  manifest,
  newFake,
  newRemotes,
  repo,
  type RemoteOptions,
  type Recording,
} from "./testing.ts";

const start = Date.parse("2026-03-10T12:00:00Z");

const setup = (options: RemoteOptions) => {
  const fake = newFake(initial);
  const recording: Recording = { lines: [], uses: [] };
  fake.usage.set("stale", 3);

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      hostLayer(fake, recording),
      heldLayer(),
      BunServices.layer,
    ).pipe(
      Layer.provideMerge(newRemotes(options)),
      Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
      Layer.provideMerge(TestClock.layer()),
    ),
  );

  return { fake, recording, runtime };
};

test("a manifest that exits non-zero fails the step for good, with its first stderr line", async () => {
  const world = setup({ failure: "boom: no manifest\nat src/cli.ts" });

  try {
    const result = await world.runtime.runPromise(
      Effect.result(check(input(), context(false))),
    );

    expect(Result.isFailure(result)).toBe(true);

    if (Result.isFailure(result)) {
      expect(result.failure.transient).toBe(false);
      expect(result.failure.message).toContain("boom: no manifest");
      expect(result.failure.message).not.toContain("at src/cli.ts");
    }
  } finally {
    await world.runtime.dispose();
  }
});

test("a manifest that isn't what was expected fails the step for good", async () => {
  const world = setup({ output: JSON.stringify([{ repo: "acme/widgets" }]) });

  try {
    const result = await world.runtime.runPromise(
      Effect.result(check(input(), context(false))),
    );

    expect(Result.isFailure(result) && result.failure.transient).toBe(false);
  } finally {
    await world.runtime.dispose();
  }
});

test("a repository the manifest doesn't know has no findings and a log line", async () => {
  const world = setup({
    entries: manifest.filter((entry) => entry.repo !== repo),
  });

  try {
    const findings = await world.runtime.runPromise(
      check(input(), context(false)),
    );

    expect(findings).toEqual([]);

    expect(world.recording.lines).toEqual([
      "info acme/widgets isn't in the labels manifest",
    ]);

    expect(world.fake.counters.requests).toBe(0);
  } finally {
    await world.runtime.dispose();
  }
});

test("check, act and check again: renames, a create, a delete, and the used label left", async () => {
  const world = setup({});

  try {
    const findings = await world.runtime.runPromise(
      check(input(), context(false)),
    );

    expect(findings.map((finding) => finding.key)).toEqual([
      "labels:acme/widgets:create:Docs",
      "labels:acme/widgets:update:bugfix",
      "labels:acme/widgets:update:enhancement",
      "labels:acme/widgets:update:web-ui",
      "labels:acme/widgets:delete:wontfix",
    ]);

    expect(findings.map((finding) => finding.summary)).toContain(
      "Rename bugfix to Bug",
    );

    expect(world.recording.lines).toContain(
      "info left stale, on 3 issues and pull requests",
    );

    const outcome = await world.runtime.runPromise(
      act(findings, input(), context(false)),
    );

    expect(outcome.outcome).toBe("done");
    expect(outcome.summary).toBe("Created 1, renamed 3, deleted 1");

    expect(outcome.outputs).toEqual([
      Output.cases.Labels.make({
        repo,
        changed: ["Docs", "Bug", "Feature", "Web UI", "wontfix"],
      }),
    ]);

    expect(world.recording.uses).toEqual(["read", "labels"]);

    expect(
      await world.runtime.runPromise(check(input(), context(false))),
    ).toEqual([]);

    expect(
      [...world.fake.labels.values()].map((label) => label.name).toSorted(),
    ).toEqual(["Bug", "Docs", "Feature", "Hacktoberfest", "Web UI", "stale"]);
  } finally {
    await world.runtime.dispose();
  }
});

test("a change GitHub refuses for good fails the step, and the other changes are still applied", async () => {
  const world = setup({});

  try {
    const findings = await world.runtime.runPromise(
      check(input(), context(false)),
    );

    world.fake.labels.set("bug", {
      name: "Bug",
      color: "ededed",
      description: "",
    });

    const outcome = await world.runtime.runPromise(
      act(findings, input(), context(false)),
    );

    expect(outcome.outcome).toBe("failed");
    expect(outcome.summary).toContain("Rename bugfix to Bug");
    expect(outcome.summary).toContain("422");
    expect(outcome.summary).not.toContain("Rename enhancement to Feature");

    expect(outcome.outputs).toEqual([
      Output.cases.Labels.make({
        repo,
        changed: ["Docs", "Feature", "Web UI", "wontfix"],
      }),
    ]);

    expect(
      [...world.fake.labels.values()].map((label) => label.name).toSorted(),
    ).toEqual([
      "Bug",
      "Docs",
      "Feature",
      "Hacktoberfest",
      "Web UI",
      "bugfix",
      "stale",
    ]);
  } finally {
    await world.runtime.dispose();
  }
});

test("hold changes nothing on GitHub and holds one item for the run, once", async () => {
  const world = setup({});

  try {
    const findings = await world.runtime.runPromise(
      check(input(), context(true)),
    );

    const held = () =>
      world.runtime.runPromise(act(findings, input(), context(true)));

    const first = await held();
    const second = await held();

    expect(first.outcome).toBe("held");
    expect(world.fake.counters.writes).toBe(0);
    expect(world.recording.uses).not.toContain("labels");
    expect(second.outputs).toEqual(first.outputs);

    const items = await world.runtime.runPromise(
      Effect.flatMap(Held, (service) => service.list({ states: ["open"] })),
    );

    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe("Label changes for acme/widgets");
    expect(items[0]?.summary).toContain("Rename bugfix to Bug");
    expect(items[0]?.about).toEqual({
      run: context(true).run,
      repo,
      subject: `labels:${repo}`,
    });
  } finally {
    await world.runtime.dispose();
  }
});
