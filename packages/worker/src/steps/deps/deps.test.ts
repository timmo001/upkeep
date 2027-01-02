/**
 * The `deps` step end to end over a real git origin on `file://`, Held's and
 * Checks' real `layerSql`, W3's `CheckRunner` and an npm registry in memory:
 * what a check finds, what an act pushes, a release whose checks fail that is
 * kept for an agent and never pushed, a held push that changes nothing, and
 * that checks run at the commit that gets pushed, not at the base, and that
 * only a repository with Renovate off is applied.
 */
import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { RunId } from "@upkeep/api/ids";
import type { Finding, StepOutcome } from "@upkeep/api/steps";
import type { Schema } from "effect";
import {
  messagesOn,
  originOf,
  outsidePush,
  repoSlug,
  seedOrigin,
  sh,
  tipOn,
} from "../../checkouts/testing.ts";
import { step } from "./index.ts";
import {
  addFile,
  badPatch,
  callsLog,
  clearCalls,
  context,
  input,
  openWorld,
  repo,
} from "./testing.ts";

const open = () => {
  const world = openWorld();

  return {
    ...world,
    check: () => world.run(step.check(input(), context(false)), false),
    act: (findings: ReadonlyArray<Finding>, hold: boolean) =>
      world.run(step.act(findings, input(), context(hold)), hold),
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

const keys = (findings: ReadonlyArray<Finding>) =>
  findings.map((finding) => finding.key).toSorted();

const outcomeOf = (outcome: StepOutcome) => outcome.outcome;

/** Deletes a file from `main` of the origin as someone outside Upkeep. */
const removeFile = (root: string, file: string) => {
  const clone = `${root}/remove`;

  sh(root, ["clone", "--quiet", originOf(root, repo), clone]);
  sh(clone, ["rm", "--quiet", file]);
  sh(clone, ["commit", "--quiet", "-m", `Remove ${file}`]);
  sh(clone, ["push", "--quiet", "origin", "HEAD:refs/heads/main"]);
};

test("a pyproject.toml pin is locked again where it's depended on, without a file that can't be written", async () => {
  const world = open();

  const show = (file: string) =>
    sh(originOf(world.root, repo), ["show", `refs/heads/main:${file}`]);

  try {
    world.registry.set("pyalpha", ["1.0.0", "1.1.0"]);
    world.registry.set("pybeta", ["1.0.0", "1.1.0"]);

    for (const [file, content] of [
      [
        "renovate.json",
        JSON.stringify({
          enabled: false,
          lockFileMaintenance: { enabled: true },
          packageRules: [{ matchManagers: ["pep621"], groupName: "python" }],
        }),
      ],
      [
        "connector/pyproject.toml",
        `[project]\ndependencies = ["pyalpha==1.0.0"]\n`,
      ],
      [
        "integration/pyproject.toml",
        `[project]\ndependencies = ["connector"]\n[tool.uv.sources]\nconnector = { path = "../connector" }\n`,
      ],
      ["integration/uv.lock", "# old\n"],
      ["ranged/pyproject.toml", `[project]\ndependencies = ["pybeta<1.1"]\n`],
      [".mise/locks/pipx-a/1.0.0/pyproject.toml", "[project]\n"],
      [".mise/locks/pipx-a/1.0.0/uv.lock", "# mise's\n"],
    ] as const)
      addFile(world.root, repo, file, content);

    clearCalls();
    await world.act(await world.check(), false);

    expect(show("connector/pyproject.toml")).toContain("pyalpha==1.1.0");
    expect(show("ranged/pyproject.toml")).toContain("pybeta<1.1");
    expect(show(".mise/locks/pipx-a/1.0.0/uv.lock")).toBe("# mise's");

    const uv = (await callsLog()).filter((line) => line.includes(" uv "));

    expect(uv.map((line) => line.replace(/^.*\/integration /, ""))).toEqual([
      "uv lock --refresh-package pyalpha",
      "uv lock --upgrade",
    ]);
  } finally {
    await world.close();
  }
}, 60_000);

test("lock file maintenance keeps held packages where they are and leaves the lockfiles the config turns off", async () => {
  const world = open();

  const show = (file: string) =>
    sh(originOf(world.root, repo), ["show", `refs/heads/main:${file}`]);

  const locked = (versions: Record<string, string>) =>
    Object.entries(versions)
      .map(
        ([name, version]) =>
          `[[package]]\nname = "${name}"\nversion = "${version}"\n`,
      )
      .join("\n");

  const before = locked({ pyfree: "1.0.0", pyheld: "1.0.0", pylater: "1.0.0" });
  const project = "[project]\ndependencies = []\n";

  try {
    for (const [file, content] of [
      [
        "renovate.json",
        JSON.stringify({
          enabled: false,
          lockFileMaintenance: { enabled: true },
          packageRules: [
            {
              matchRepositories: [repo],
              matchPackageNames: ["pyheld"],
              enabled: false,
            },
            {
              matchPackageNames: ["pylater"],
              matchUpdateTypes: ["lockFileMaintenance"],
              enabled: false,
            },
            {
              matchRepositories: [repo],
              matchFileNames: ["off/uv.lock"],
              enabled: false,
            },
            {
              matchRepositories: ["acme/other"],
              matchFileNames: ["free/uv.lock"],
              enabled: false,
            },
            {
              matchManagers: ["npm"],
              matchUpdateTypes: ["lockFileMaintenance"],
              enabled: false,
            },
          ],
        }),
      ],
      ["free/pyproject.toml", project],
      ["free/uv.lock", before],
      ["forced/pyproject.toml", project],
      ["forced/uv.lock", before],
      ["forced/moves.lock", locked({ pyfree: "2.0.0", pyheld: "2.0.0" })],
      ["off/pyproject.toml", project],
      ["off/uv.lock", before],
    ] as const)
      addFile(world.root, repo, file, content);

    clearCalls();
    await world.act(await world.check(), false);

    const calls = await callsLog();

    expect(
      calls
        .filter((line) => line.includes(" uv "))
        .map((line) => line.replace(/^.*\/(\w+) uv /, "$1: ")),
    ).toEqual([
      "forced: lock --upgrade-package pyfree",
      "free: lock --upgrade-package pyfree",
    ]);
    expect(show("free/uv.lock")).not.toBe(before.trim());
    expect(show("forced/uv.lock")).toBe(before.trim());
    expect(show("pnpm-lock.yaml")).toContain("# seed");
    expect(world.recording.lines.join("\n")).toContain(
      "forced/uv.lock is left as it was: upgrading the other packages would move pyheld, which is held, from 1.0.0 to 2.0.0",
    );
  } finally {
    await world.close();
  }
}, 60_000);

test("an update that would move a held package is kept, and leaves the lockfile as it was", async () => {
  const world = open();

  const show = (file: string) =>
    sh(originOf(world.root, repo), ["show", `refs/heads/main:${file}`]);

  const locked = (alpha: string, held: string) =>
    `[[package]]\nname = "pyalpha"\nversion = "${alpha}"\n\n[[package]]\nname = "pyheld"\nversion = "${held}"\n`;

  try {
    world.registry.set("pyalpha", ["1.0.0", "1.1.0"]);

    for (const [file, content] of [
      [
        "renovate.json",
        JSON.stringify({
          enabled: false,
          packageRules: [
            { matchManagers: ["pep621"], groupName: "python" },
            { matchPackageNames: ["pyheld"], enabled: false },
          ],
        }),
      ],
      ["app/pyproject.toml", `[project]\ndependencies = ["pyalpha==1.0.0"]\n`],
      ["app/uv.lock", locked("1.0.0", "1.0.0")],
      ["app/moves.lock", locked("1.1.0", "2.0.0")],
    ] as const)
      addFile(world.root, repo, file, content);

    await world.act(await world.check(), false);

    expect(show("app/pyproject.toml")).toContain("pyalpha==1.0.0");
    expect(show("app/uv.lock")).toBe(locked("1.0.0", "1.0.0").trim());
    expect(world.recording.lines.join("\n")).toContain(
      "app/uv.lock is left as it was: the update would move pyheld, which is held, from 1.0.0 to 2.0.0",
    );
  } finally {
    await world.close();
  }
}, 60_000);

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

test("checks run at the commit that is pushed, never at the base, and a group that fails is rolled back so the next starts from the tip", async () => {
  const world = open();

  try {
    world.registry.get("alpha")?.push("1.1.0");
    world.registry.get("beta")?.push(`1.2.${badPatch}`);

    const base = tipOn(world.root, repo, "main");
    const found = await world.check();
    const outcome = await world.act(found, false);
    const history = world.history();
    const { checked } = world.recording;

    expect(outcomeOf(outcome)).toBe("done");
    expect(world.manifest()).toContain('"alpha": "1.1.0"');
    expect(world.manifest()).not.toContain(`.${badPatch}"`);
    expect(checked.length).toBeGreaterThan(0);
    expect(checked).not.toContain(base ?? "");

    // Every check that passed ran at a commit that is now on the origin; only the failed group's isn't
    const strays = checked.filter((sha) => !history.includes(sha));

    expect(strays).toHaveLength(1);
    expect(checked.at(-1)).toBeDefined();
    expect(history).toContain(tipOn(world.root, repo, "main") ?? "");
    expect(outcome.findings).toHaveLength(1);
  } finally {
    await world.close();
  }
}, 60_000);

test("a repository with no check is never pushed, left for no agent, and held once", async () => {
  const world = open();

  try {
    world.recording.settings.deps = {};
    world.registry.get("alpha")?.push("1.1.0");

    const before = tipOn(world.root, repo, "main");
    const found = await world.check();
    const first = await world.act(found, false);

    const again = await world.run(
      step.act(found, input(), {
        ...context(false),
        run: RunId.make("run_2"),
      }),
      false,
    );

    expect(first.outputs.map((output) => output._tag)).toEqual(["Held"]);
    expect(again.outputs).toEqual([]);
    expect([...first.findings, ...again.findings]).toEqual([]);
    expect(tipOn(world.root, repo, "main")).toBe(before);
    expect(world.pushes.asked).toBe(0);
  } finally {
    await world.close();
  }
});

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
    world.pushes.races[repo] = 1;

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

// Each config changes after the check, so `act` has to read the branch's own
const notOff = [
  {
    name: "Renovate on",
    config: '{ "lockFileMaintenance": { "enabled": true } }',
    outcome: "done",
    outputs: ["Report"],
  },
  {
    name: "no config",
    config: undefined,
    outcome: "done",
    outputs: ["Report"],
  },
  {
    name: "a config that can't be read",
    config: "{",
    outcome: "failed",
    outputs: [],
  },
] as const;

for (const each of notOff)
  test(`a repository with ${each.name} is reported, never applied`, async () => {
    const world = open();

    try {
      world.registry.get("alpha")?.push("1.1.0");

      const found = await world.check();

      if (each.config === undefined) removeFile(world.root, "renovate.json");
      else addFile(world.root, repo, "renovate.json", each.config);

      const before = tipOn(world.root, repo, "main");
      const outcome = await world.act(found, false);

      expect(outcomeOf(outcome)).toBe(each.outcome);
      expect(outcome.outputs.map((output) => output._tag)).toEqual([
        ...each.outputs,
      ]);
      expect(tipOn(world.root, repo, "main")).toBe(before);
      expect(world.pushes.asked).toBe(0);
    } finally {
      await world.close();
    }
  }, 60_000);

/** A submodule repository, as GitHub would name it. */
const library = repoSlug("acme/a-lib");

/** What points git at the origins on disk instead of GitHub. */
const offline = (root: string) => ({
  GIT_ALLOW_PROTOCOL: "file",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: `url.file://${root}/origins/.insteadOf`,
  GIT_CONFIG_VALUE_0: "https://github.com/",
});

/**
 * A world whose project has `a-lib` as a submodule, its repository since moved
 * on to a commit holding `value`, which the API answers with.
 */
const openWithSubmodule = (value: string, answered?: string) => {
  const api: Record<string, Schema.Json> = {};
  const world = openWorld([repo], api);
  const settings = offline(world.root);

  Object.assign(process.env, settings);
  seedOrigin(world.root, library);

  const commit = (content: string) =>
    outsidePush(world.root, library, "main", "value.txt", content);

  const pinned = commit("ok\n");
  const clone = `${world.root}/submodule`;

  sh(world.root, ["clone", "--quiet", originOf(world.root, repo), clone]);
  sh(clone, [
    "submodule",
    "--quiet",
    "add",
    `https://github.com/${library}.git`,
    "a-lib",
  ]);
  writeFileSync(
    `${clone}/renovate.json`,
    JSON.stringify({ enabled: false, "git-submodules": { enabled: true } }),
  );
  sh(clone, ["commit", "--quiet", "-am", "Add a submodule"]);
  sh(clone, ["push", "--quiet", "origin", "HEAD:refs/heads/main"]);

  const latest = commit(value);

  api[`/repos/${library}/commits/main`] = {
    sha: answered ?? latest,
    commit: { committer: { date: "2026-01-01T00:00:00Z" } },
  };
  world.registry.get("alpha")?.push("1.1.0");

  // Passes where the submodule isn't checked out, and where it holds anything but `bad`
  world.recording.settings.deps = {
    checks: { [repo]: ["! grep -qs bad a-lib/value.txt"] },
  };

  const origin = (args: ReadonlyArray<string>) =>
    sh(originOf(world.root, repo), args);

  return {
    ...world,
    pinned,
    latest,
    pointer: () => origin(["rev-parse", "main:a-lib"]),
    changedBy: (subject: string) =>
      origin(["log", "--format=", "--name-only", `--grep=^${subject}`, "main"]),
    apply: async () => {
      const found = await world.run(step.check(input(), context(false)), false);

      return world.run(step.act(found, input(), context(false)), false);
    },
    close: async () => {
      for (const name of Object.keys(settings)) delete process.env[name];

      await world.close();
    },
  };
};

test("a check the machine failed is tried again at the end of the run, and its update pushed", async () => {
  const world = openWorld();
  const marker = `${world.root}/failed-once`;

  try {
    world.registry.get("alpha")?.push("1.1.0");
    world.recording.settings.deps = {
      checks: {
        [repo]: [
          `[ -f ${marker} ] || { : > ${marker}; echo 'mise ERROR Failed to install npm:tool@1.0.0: no' >&2; exit 1; }`,
        ],
      },
    };

    const found = await world.run(step.check(input(), context(false)), false);

    const outcome = await world.run(
      step.act(found, input(), context(false)),
      false,
    );

    expect(outcome.findings).toEqual([]);
    expect(messagesOn(world.root, repo, "main")[0]).toContain("Update alpha");
  } finally {
    await world.close();
  }
}, 60_000);

/** Beta's check stops once on a fault on the machine, and passes after. */
const betaStopsOnce = (world: ReturnType<typeof open>) => {
  const marker = `${world.root}/failed-once`;

  world.registry.get("alpha")?.push("1.1.0");
  world.registry.get("beta")?.push("1.1.0");
  world.recording.settings.deps = {
    checks: {
      [repo]: [
        `! grep -q '"beta": "1.1.0"' package.json || [ -f ${marker} ] || { : > ${marker}; echo 'mise ERROR Failed to install npm:tool@1.0.0: no' >&2; exit 1; }`,
      ],
    },
  };
};

test("a second attempt that fails gives its own reason, and what the first pushed stays pushed", async () => {
  const world = open();

  try {
    betaStopsOnce(world);

    const found = await world.check();

    // Takes the first push and refuses every one after it
    writeFileSync(
      `${originOf(world.root, repo)}/hooks/pre-receive`,
      "#!/bin/sh\n[ ! -f taken ] && : > taken\n",
      { mode: 0o755 },
    );

    const outcome = await world.act(found, false);

    expect(outcomeOf(outcome)).toBe("failed");
    expect(outcome.outputs.map((output) => output._tag)).toEqual(["Push"]);
    expect(outcome.findings.map((finding) => finding.summary)).toEqual([
      expect.stringContaining("the push to main was rejected"),
    ]);
    expect(world.manifest()).toContain('"alpha": "1.1.0"');
  } finally {
    await world.close();
  }
}, 60_000);

test("a held push says what both attempts would push, on one card", async () => {
  const world = open();

  try {
    betaStopsOnce(world);

    const outcome = await world.act(await world.check(), true);
    const cards = await world.held();

    expect(outcome.outputs.map((output) => output._tag)).toEqual(["Held"]);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.summary).toContain("Update alpha");
    expect(cards[0]?.summary).toContain("Update beta");
    expect(cards[0]?.title).toContain(
      `Would push ${cards[0]?.summary.split("\n").length} commits`,
    );
    expect(world.pushes.landed).toBe(0);
  } finally {
    await world.close();
  }
}, 60_000);

test("a submodule update that passes is pushed as a pointer change", async () => {
  const world = openWithSubmodule("new\n");

  try {
    const outcome = await world.apply();

    expect(outcome.findings).toEqual([]);
    expect(world.pointer()).toBe(world.latest);
    expect(world.changedBy("Update a-lib")).toBe("a-lib");
    expect(tipOn(world.root, library, "main")).toBe(world.latest);
  } finally {
    await world.close();
  }
}, 60_000);

test("a submodule update that fails its check is kept, and the next group starts clean", async () => {
  const world = openWithSubmodule("bad\n");

  try {
    const outcome = await world.apply();

    expect(outcome.findings).toHaveLength(1);
    expect(JSON.stringify(outcome.findings)).toContain("checks failed");
    expect(world.pointer()).toBe(world.pinned);
    // Its group is applied after, and would fail the check with `bad` still checked out
    expect(messagesOn(world.root, repo, "main")[0]).toContain("Update alpha");
  } finally {
    await world.close();
  }
}, 60_000);

test("a submodule that can't be moved leaves the recorded ones for the next group", async () => {
  const world = openWithSubmodule("new\n", "b".repeat(40));

  try {
    // Fails with the submodule not checked out
    world.recording.settings.deps = {
      checks: { [repo]: ["test -f a-lib/value.txt"] },
    };

    const outcome = await world.apply();

    expect(outcome.findings).toHaveLength(1);
    expect(JSON.stringify(outcome.findings)).toContain("git fetch");
    expect(messagesOn(world.root, repo, "main")[0]).toContain("Update alpha");
  } finally {
    await world.close();
  }
}, 60_000);

test("a submodule that can't be read keeps only its own group back", async () => {
  const world = openWithSubmodule("new\n");

  try {
    rmSync(originOf(world.root, library), { recursive: true });

    const outcome = await world.apply();

    expect(outcome.findings).toHaveLength(1);
    expect(JSON.stringify(outcome.findings)).toContain("git submodule");
    expect(world.pointer()).toBe(world.pinned);
    expect(messagesOn(world.root, repo, "main")[0]).toContain("Update alpha");
  } finally {
    await world.close();
  }
}, 60_000);
