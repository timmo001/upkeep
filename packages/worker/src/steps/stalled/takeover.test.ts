/**
 * The `stalled-updates` step's `act` over real git origins on `file://` with
 * update pull requests as `refs/pull/N/head`: that checks run at the commit
 * that gets pushed and a failing update is rolled back before the next
 * starts, and that a pull request GitHub won't let it comment on keeps the
 * push and the other closes instead of failing the whole repository.
 */
import { expect, test } from "bun:test";
import type { Finding } from "@upkeep/api/steps";
import { StepCall, isBound } from "@upkeep/api/steps";
import { Predicate } from "effect";
import { originOf, outsidePush, sh, tipOn } from "../../checkouts/testing.ts";
import {
  checkCommand,
  context,
  manifest,
  openWorld,
  repo,
} from "../deps/testing.ts";
import { step } from "./index.ts";

const input = () => {
  const call = StepCall.cases["stalled-updates"].make({ repo });

  if (!isBound(call) || !Predicate.isTagged(call, "stalled-updates"))
    throw new Error("The stalled-updates step's input didn't bind");

  return call;
};

const open = () => {
  const world = openWorld();

  world.recording.settings.stalled = { checks: { [repo]: [checkCommand] } };

  /** An update pull request: a branch off `main` that changes one package, named by `refs/pull/N/head`. */
  const pull = (number: number, versions: Record<string, string>) => {
    outsidePush(
      world.root,
      repo,
      `pr-${number}`,
      "package.json",
      manifest(versions),
      `Update ${number}`,
    );

    const bare = originOf(world.root, repo);

    sh(bare, [
      "update-ref",
      `refs/pull/${number}/head`,
      `refs/heads/pr-${number}`,
    ]);
  };

  return {
    ...world,
    pull,
    act: (findings: ReadonlyArray<Finding>) =>
      world.run(step.act(findings, input(), context(false)), false),
    manifest: () =>
      sh(world.root, [
        "--git-dir",
        originOf(world.root, repo),
        "show",
        "main:package.json",
      ]),
    history: () =>
      sh(originOf(world.root, repo), ["rev-list", "refs/heads/main"]).split(
        "\n",
      ),
  };
};

const finding = (number: number, title: string): Finding => ({
  key: `stalled:${repo}:${number}`,
  kind: "stalled-pr",
  summary: title,
  repo,
  data: { number, title },
});

test("checks run at the commit that is pushed, and a failing update is rolled back before the next starts", async () => {
  const world = open();

  try {
    world.pull(7, { beta: "1.2.99" });
    world.pull(5, { alpha: "1.1.0" });

    const base = tipOn(world.root, repo, "main");

    const outcome = await world.act([
      finding(7, "Bad beta"),
      finding(5, "Update alpha"),
    ]);

    const history = world.history();
    const { checked } = world.recording;

    expect(outcome.outcome).toBe("done");
    expect(world.manifest()).toContain('"alpha": "1.1.0"');
    expect(world.manifest()).not.toContain(".99");
    expect(world.pushes.landed).toBe(1);
    expect(outcome.findings.map((one) => one.key)).toEqual([
      `stalled:${repo}:7`,
    ]);
    expect(JSON.stringify(outcome.findings)).toContain("checks failed");
    expect(checked).not.toContain(base ?? "");
    expect(checked.filter((sha) => history.includes(sha))).toEqual([
      tipOn(world.root, repo, "main") ?? "",
    ]);
  } finally {
    await world.close();
  }
}, 60_000);

test("where Upkeep's App isn't installed, a landed pull request is closed without a comment", async () => {
  const world = open();

  try {
    world.recording.appInstalled = false;
    world.pull(5, { alpha: "1.1.0" });

    const outcome = await world.act([finding(5, "Update alpha")]);

    expect(outcome.outputs.map((output) => output._tag)).toEqual(["Push"]);
    expect(outcome.summary).toBe("Took over 1 stalled updates");
    expect(world.recording.lines.join("\n")).toContain(
      "closed without a comment",
    );
    expect(world.counters.writes).toEqual([`PATCH /repos/${repo}/pulls/5`]);
  } finally {
    await world.close();
  }
}, 60_000);

test("a pull request that can't be closed keeps the push and the other closes", async () => {
  const world = open();

  try {
    world.pull(5, { alpha: "1.1.0" });
    world.pull(6, { gamma: "1.1.0" });
    world.counters.refused.add(6);

    const outcome = await world.act([
      finding(5, "Update alpha"),
      finding(6, "Update gamma"),
    ]);

    expect(outcome.outcome).toBe("done");
    expect(world.manifest()).toContain('"alpha": "1.1.0"');
    expect(world.manifest()).toContain('"gamma": "1.1.0"');
    expect(outcome.outputs.map((output) => output._tag)).toEqual([
      "Push",
      "Comment",
    ]);
    expect(outcome.findings.map((one) => one.key)).toEqual([
      `stalled:${repo}:6`,
    ]);
    expect(JSON.stringify(outcome.findings)).toContain("couldn't be closed");
  } finally {
    await world.close();
  }
}, 60_000);
