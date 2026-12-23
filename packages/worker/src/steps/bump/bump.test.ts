/**
 * The `bump` step's `act` over real git origins on `file://`: that one
 * consumer that can't install is left for an agent while the others land,
 * that its checks run at the commit it would push and a failing one is rolled
 * back, that tools and dependencies are installed before the manifest is
 * edited, and that a push rejected twice fails only its consumer.
 */
import { expect, test } from "bun:test";
import type { Finding } from "@upkeep/api/steps";
import type { RepoSlug } from "@upkeep/api/ids";
import { originOf, sh, tipOn } from "../../checkouts/testing.ts";
import {
  bumpInput,
  callsLog,
  checkCommand,
  clearCalls,
  context,
  gadgets,
  openWorld,
  repo,
} from "../deps/testing.ts";
import { step } from "./index.ts";

const open = () => {
  const world = openWorld([repo, gadgets]);

  world.recording.settings.bump = { checks: { [repo]: [checkCommand] } };

  clearCalls();

  return {
    ...world,
    act: (
      findings: ReadonlyArray<Finding>,
      name: string,
      version: string,
      hold = false,
    ) =>
      world.run(
        step.act(findings, bumpInput(name, version), context(hold)),
        hold,
      ),
    manifest: (slug: RepoSlug) =>
      sh(world.root, [
        "--git-dir",
        originOf(world.root, slug),
        "show",
        "main:package.json",
      ]),
    history: (slug: RepoSlug) =>
      sh(originOf(world.root, slug), ["rev-list", "refs/heads/main"]).split(
        "\n",
      ),
  };
};

const finding = (slug: RepoSlug, name: string, version: string): Finding => ({
  key: `bump:${slug}:${name}@${version}`,
  kind: "bump-consumer",
  summary: `Move ${name} to ${version} in ${slug}`,
  repo: slug,
});

test("a consumer where Renovate runs is left, with one line in the run log", async () => {
  const tree = {
    sha: "main",
    tree: [
      { path: "package.json", type: "blob" },
      { path: "renovate.json", type: "blob" },
    ],
  };

  const world = openWorld([repo], {
    "/search/code": { total_count: 0, incomplete_results: false, items: [] },
    [`/repos/${repo}/git/trees/HEAD`]: tree,
    [`/repos/${repo}/git/trees/main`]: tree,
    [`/repos/${repo}/contents/package.json`]: {
      dependencies: { alpha: "1.0.0" },
    },
    [`/repos/${repo}/contents/renovate.json`]: {},
  });

  try {
    world.registry.get("alpha")?.push("1.1.0");

    expect(
      await world.run(
        step.check(bumpInput("alpha", "1.1.0"), context(false)),
        false,
      ),
    ).toEqual([]);
    expect(
      world.recording.lines.filter((each) => each.includes(": left, ")),
    ).toEqual([`info ${repo}: left, Renovate updates it`]);
  } finally {
    await world.close();
  }
});

test("a consumer that can't install is left for an agent and the others still land", async () => {
  const world = open();

  try {
    world.registry.get("alpha")?.push("1.1.0");

    const gadgetsTip = tipOn(world.root, gadgets, "main");

    const outcome = await world.act(
      [finding(gadgets, "alpha", "1.1.0"), finding(repo, "alpha", "1.1.0")],
      "alpha",
      "1.1.0",
    );

    expect(outcome.outcome).toBe("done");
    expect(outcome.outputs.map((output) => output._tag)).toEqual(["Push"]);
    expect(world.manifest(repo)).toContain('"alpha": "1.1.0"');
    expect(tipOn(world.root, gadgets, "main")).toBe(gadgetsTip);
    expect(outcome.findings.map((one) => one.repo)).toEqual([gadgets]);
    expect(JSON.stringify(outcome.findings)).toContain("gadgets can't install");
  } finally {
    await world.close();
  }
}, 60_000);

test("checks run at the commit that would be pushed, and a failing bump is rolled back and never pushed", async () => {
  const world = open();

  try {
    world.registry.get("alpha")?.push("1.1.0");
    world.registry.get("alpha")?.push("1.2.99");

    const base = tipOn(world.root, repo, "main");

    const outcome = await world.act(
      [finding(repo, "alpha", "1.2.99")],
      "alpha",
      "1.2.99",
    );

    expect(outcome.outcome).toBe("failed");
    expect(tipOn(world.root, repo, "main")).toBe(base);
    expect(JSON.stringify(outcome.findings)).toContain("checks failed");
    expect(world.recording.checked).toHaveLength(1);
    expect(world.recording.checked).not.toContain(base ?? "");
    expect(world.history(repo)).not.toContain(world.recording.checked[0] ?? "");

    const good = await world.act(
      [finding(repo, "alpha", "1.1.0")],
      "alpha",
      "1.1.0",
    );

    expect(good.outcome).toBe("done");
    expect(world.recording.checked.at(-1)).toBe(
      tipOn(world.root, repo, "main"),
    );
  } finally {
    await world.close();
  }
}, 60_000);

test("tools and dependencies are installed before the manifest is edited", async () => {
  const world = open();

  try {
    world.registry.get("alpha")?.push("1.1.0");

    await world.act([finding(repo, "alpha", "1.1.0")], "alpha", "1.1.0");

    const log = (await callsLog()).filter((line) => line.includes("widgets"));

    const frozen = log.findIndex((line) => line.includes(" --frozen-lockfile"));

    const edited = log.findIndex((line) =>
      line.includes("--no-frozen-lockfile"),
    );

    expect(frozen).toBeGreaterThanOrEqual(0);
    expect(edited).toBeGreaterThan(frozen);
  } finally {
    await world.close();
  }
}, 60_000);

test("a push rejected twice fails only its consumer, and the sweep goes on", async () => {
  const world = open();

  try {
    world.registry.get("alpha")?.push("1.1.0");
    world.pushes.races[repo] = 2;

    const outcome = await world.act(
      [finding(repo, "alpha", "1.1.0"), finding(gadgets, "alpha", "1.1.0")],
      "alpha",
      "1.1.0",
    );

    expect(outcome.outcome).toBe("failed");
    expect(world.pushes.landed).toBe(0);
    expect(world.manifest(repo)).not.toContain('"alpha": "1.1.0"');
    expect(outcome.findings.map((one) => one.repo)).toHaveLength(2);
    expect(outcome.findings.map((one) => one.repo)).toContain(gadgets);
    expect(outcome.findings.map((one) => one.repo)).toContain(repo);
    expect(JSON.stringify(outcome.findings)).toContain("rejected");
    expect(JSON.stringify(outcome.findings)).toContain("gadgets can't install");
  } finally {
    await world.close();
  }
}, 60_000);
