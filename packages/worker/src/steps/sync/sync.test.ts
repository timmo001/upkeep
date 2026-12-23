/**
 * The `sync` step's `act` over real git origins on `file://` and a stand-in
 * for groundwork's sync CLI that copies a file into each app: that a push an
 * app loses to a moved branch is built again for that app alone, that one
 * that is rejected twice leaves earlier pushes and later apps alone, that
 * checks run at the commit that gets pushed and a failing app is rolled back,
 * and that what is left for an agent has one distinct key for each item.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { Finding } from "@upkeep/api/steps";
import type { RepoSlug } from "@upkeep/api/ids";
import { originOf, repoSlug, sh, tipOn } from "../../checkouts/testing.ts";
import {
  addFile,
  callsLog,
  clearCalls,
  context,
  gadgets,
  groundwork,
  openWorld,
  repo as widgets,
  syncInput,
} from "../deps/testing.ts";
import { step } from "./index.ts";

const aardvark = repoSlug("acme/aardvark");

// Every `mise exec` here runs as on a CI runner, with no global mise config:
// otherwise a pnpm the machine's own config names would shadow the
// stand-in's once groundwork's `mise.toml` sends its install through mise
const globalConfig = process.env.MISE_GLOBAL_CONFIG_FILE;

beforeAll(() => {
  process.env.MISE_GLOBAL_CONFIG_FILE = `${tmpdir()}/upkeep-sync-no-global-mise.toml`;
});

afterAll(() => {
  if (globalConfig === undefined) delete process.env.MISE_GLOBAL_CONFIG_FILE;
  else process.env.MISE_GLOBAL_CONFIG_FILE = globalConfig;
});

/** Copies `synced.txt` into every app, and flags `other.txt` in the one named gadgets. */
const cli = `import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const apps = args.flatMap((arg, at) => (args[at - 1] === "--app" ? [arg] : []));
const changes = [];
let flagged = false;

for (const app of apps) {
  if (!args.includes("--check")) writeFileSync(app + "/synced.txt", "synced\\n");

  changes.push({ app, path: "synced.txt", item: "theme", change: "copied", reason: "groundwork changed it" });

  if (app.includes("gadgets")) {
    changes.push({ app, path: "other.txt", item: "other", change: "flagged", reason: "edited in both" });
    flagged = true;
  }
}

console.log(JSON.stringify({ changes }));
process.exit(flagged ? 1 : 0);
`;

const open = () => {
  const world = openWorld([aardvark, gadgets, widgets, groundwork]);

  addFile(world.root, groundwork, "packages/sync/src/cli.ts", cli);
  // As groundwork pins its Bun, so the step's `mise exec` finds one on a
  // machine with no global default for it, such as a CI runner
  addFile(
    world.root,
    groundwork,
    "mise.toml",
    `[tools]\nbun = "${process.versions.bun}"\n`,
  );

  clearCalls();

  world.recording.settings.sync = {
    checks: {
      [aardvark]: ["true"],
      [gadgets]: ["false"],
      [widgets]: ["true"],
    },
  };

  return {
    ...world,
    act: (findings: ReadonlyArray<Finding>) =>
      world.run(step.act(findings, syncInput(), context(false)), false),
    has: (slug: RepoSlug) =>
      sh(world.root, [
        "--git-dir",
        originOf(world.root, slug),
        "ls-tree",
        "--name-only",
        "refs/heads/main",
      ]).includes("synced.txt"),
  };
};

const finding = (
  slug: RepoSlug,
  path: string,
  kind: "sync-change" | "sync-flagged",
): Finding => ({
  key: `sync:${slug}:${path}`,
  kind,
  summary: `${path}`,
  repo: slug,
});

const findings = [
  finding(aardvark, "synced.txt", "sync-change"),
  finding(gadgets, "synced.txt", "sync-change"),
  finding(gadgets, "other.txt", "sync-flagged"),
  finding(widgets, "synced.txt", "sync-change"),
];

test("a push an app loses to a moved branch is built again for that app, once, and the other apps are unaffected", async () => {
  const world = open();

  try {
    world.pushes.races[widgets] = 1;

    const bases = [aardvark, gadgets, widgets].map((slug) =>
      tipOn(world.root, slug, "main"),
    );

    const outcome = await world.act(findings);

    expect(outcome.outputs.map((output) => output._tag)).toEqual([
      "Push",
      "Push",
    ]);
    expect(world.pushes.landed).toBe(2);
    expect(world.has(aardvark)).toBe(true);
    expect(world.has(widgets)).toBe(true);
    expect(world.has(gadgets)).toBe(false);
    expect(tipOn(world.root, gadgets, "main")).toBe(bases[1]);

    // Checks ran at the commits that were pushed, never at a base
    expect(world.recording.checked).toContain(
      tipOn(world.root, aardvark, "main") ?? "",
    );
    expect(world.recording.checked).toContain(
      tipOn(world.root, widgets, "main") ?? "",
    );

    for (const base of bases)
      expect(world.recording.checked).not.toContain(base ?? "");

    // Each app's tools and dependencies were installed before its checks
    const installs = (await callsLog()).filter((line) =>
      line.includes("--frozen-lockfile"),
    );

    for (const name of ["aardvark", "gadgets", "widgets"])
      expect(installs.some((line) => line.includes(name))).toBe(true);
  } finally {
    await world.close();
  }
}, 60_000);

test("an app that is rejected twice is left for an agent with the earlier pushes and later apps untouched", async () => {
  const world = open();

  try {
    world.pushes.races[widgets] = 2;

    const outcome = await world.act(findings);

    expect(outcome.outcome).toBe("failed");
    expect(outcome.outputs.map((output) => output._tag)).toEqual(["Push"]);
    expect(world.pushes.landed).toBe(1);
    expect(world.has(aardvark)).toBe(true);
    expect(world.has(widgets)).toBe(false);
    expect(
      outcome.findings.find((one) => one.repo === widgets)?.summary,
    ).toContain("rejected");
  } finally {
    await world.close();
  }
}, 60_000);

test("what is left for an agent keeps a distinct key for each item, so a failed copy and a flagged one in one app don't collide", async () => {
  const world = open();

  try {
    const outcome = await world.act(findings);
    const keys = outcome.findings.map((one) => one.key);

    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.toSorted()).toEqual([
      `sync:${gadgets}:other.txt`,
      `sync:${gadgets}:synced.txt`,
    ]);
    expect(
      outcome.findings.find((one) => one.key === `sync:${gadgets}:other.txt`)
        ?.kind,
    ).toBe("sync-flagged");
    expect(
      outcome.findings.find((one) => one.key === `sync:${gadgets}:synced.txt`)
        ?.summary,
    ).toContain("checks failed");
  } finally {
    await world.close();
  }
}, 60_000);

test("an app with no check is never pushed, left for no agent, and said in Decisions", async () => {
  const world = open();

  try {
    world.recording.settings.sync = { checks: { [aardvark]: ["true"] } };

    const before = tipOn(world.root, widgets, "main");

    const outcome = await world.act([
      finding(aardvark, "synced.txt", "sync-change"),
      finding(widgets, "synced.txt", "sync-change"),
    ]);

    expect(tipOn(world.root, widgets, "main")).toBe(before);
    expect(world.has(aardvark)).toBe(true);
    expect(outcome.findings).toEqual([]);
    expect(outcome.outputs.map((output) => output._tag)).toEqual([
      "Push",
      "Held",
    ]);
  } finally {
    await world.close();
  }
}, 60_000);
