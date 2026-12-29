/**
 * A change's ID hashes what changed the way `dot git releases` did, so the
 * impact choices made there apply to the same changes here. A Bun lockfile's
 * packages resolve the way Bun nests them, so each gets its role. A path
 * counts as dependency updates only when every commit that touched it was
 * one, told apart from ordinary commits that also start with "Update".
 */
import { expect, test } from "bun:test";
import { bunLockChanges, parseUpdatesOnly, releaseFact } from "./Changes.ts";

test("a fact's ID matches the one dot made for it", () => {
  const fact = releaseFact({
    kind: "file",
    path: "src/index.ts",
    previousPath: null,
    changeType: "modified",
    before: "100644:aaaa",
    after: "100644:bbbb",
    dependency: null,
    role: null,
    submodule: null,
    subject: null,
    detail: "M src/index.ts",
    complete: true,
    changedLines: 12,
  });

  expect(fact.id).toBe(
    "5449dca4557d89ac13e88fdc971a1634fc27dcabf651bef301e26d64292455b3",
  );
});

const bot = "upkeep[bot] <1+upkeep[bot]@users.noreply.github.com>";

// As `git log -z --raw` prints it: a header, NUL and newline, then each
// path's modes and IDs and the path, all NUL-separated
const commit = (
  author: string,
  subject: string,
  coAuthor: string,
  paths: ReadonlyArray<string>,
  run = "",
  mode = "100644",
) => {
  const entries = paths.map(
    (path) => `:${mode} ${mode} aaaa bbbb M\0${path}\0`,
  );

  return `\x1e${author}\x1f${subject}\x1f${run}\x1f${coAuthor}\0\n${entries.join("")}`;
};

const quietPaths = (...commits: ReadonlyArray<string>) =>
  [...parseUpdatesOnly(commits.join(""))].toSorted();

test("only paths every touching commit updated a dependency in are quiet", () => {
  expect(
    quietPaths(
      commit("Me", "Update Effect", bot, ["dist/index.js", "bun.lock"]),
      commit("Me", "Update oxlint to 1.91.0", "", ["package.json"]),
      commit("Me", "Update checks digest to c0562b3", "", ["ci.yml"]),
      commit("renovate[bot]", "Update github actions (#882)", "", ["a.yml"]),
      commit("Me", "Lock file maintenance (#900)", bot, ["bun.lock"]),
      commit("Me", "Update views", "", ["views/package.json"]),
      commit("Me", "Update docs to 2 columns", "", ["docs.ts"]),
      commit("Me", "Rebuild action bundles (#899)", bot, ["dist/other.js"]),
      commit("Me", "Run the AUR job when it's skipped", "", ["ci.yml"]),
    ),
  ).toEqual(["a.yml", "bun.lock", "dist/index.js", "package.json"]);
});

test("Upkeep's own commit is an update when it touches a dependency file", () => {
  expect(
    quietPaths(
      commit("Me", "Update oxlint", "", ["pnpm-lock.yaml"], "run_1"),
      commit(
        "Me",
        "Bump timmo001/workflows to 20261229.0",
        "",
        [".github/workflows/ci.yml", "dist/index.js"],
        "run_2",
      ),
      commit("Me", "Update the retry backoff", "", ["src/retry.ts"], "run_3"),
      commit("Me", "Update alert spacing", bot, ["src/alerts.ts"]),
      commit("Me", "Bump the timeout to 30s", "", ["src/time.ts"], "run_4"),
      commit(
        "Me",
        "Update plugins/devices",
        "",
        ["devices"],
        "run_5",
        "160000",
      ),
    ),
  ).toEqual([
    ".github/workflows/ci.yml",
    "devices",
    "dist/index.js",
    "pnpm-lock.yaml",
  ]);
});

test("an automatic fix that also adds a package is not an update", () => {
  expect(
    quietPaths(
      commit(
        "Me",
        "Update auth handler and add zod",
        "",
        ["src/auth.ts", "package.json", "bun.lock"],
        "run_1",
      ),
    ),
  ).toEqual([]);
});

test("a file an ordinary commit also touched is not quiet", () => {
  expect(
    quietPaths(
      commit("Me", "Add a build script", "", ["package.json"], "run_1"),
      commit("Me", "Update oxlint", "", ["package.json", "bun.lock"], "run_2"),
    ),
  ).toEqual(["bun.lock"]);
});

test("a lockfile's packages resolve past scopes and from workspaces", () => {
  const lock = JSON.stringify({
    lockfileVersion: 1,
    workspaces: {
      "": { name: "app", dependencies: { "@npmcli/run-script": "10.0.4" } },
      plugin: { name: "@app/plugin", dependencies: { effect: "4.1.0" } },
    },
    packages: {
      "@app/plugin": ["@app/plugin@workspace:plugin"],
      "@app/plugin/effect": ["effect@4.1.0", "", {}, "sha512-a"],
      "@npmcli/node-gyp": ["@npmcli/node-gyp@5.0.0", "", {}, "sha512-b"],
      "@npmcli/run-script": [
        "@npmcli/run-script@10.0.4",
        "",
        {
          dependencies: { "@npmcli/node-gyp": "^5.0.0", "node-gyp": "^12.1.0" },
        },
        "sha512-c",
      ],
      "node-gyp": ["node-gyp@12.4.0", "", {}, "sha512-d"],
    },
  });

  const { facts, errors } = bunLockChanges("bun.lock", null, lock, {
    policy: "application",
    versioning: "semver",
    fork: null,
    sourceMinorThreshold: undefined,
    sourceExcludes: [],
    overrides: [],
  });

  expect(errors).toEqual([]);
  expect(facts.map((fact) => [fact.detail, fact.role])).toEqual([
    ["Locked package: @app/plugin/effect", "runtime"],
    ["Locked package: @npmcli/node-gyp", "runtime"],
    ["Locked package: @npmcli/run-script", "runtime"],
    ["Locked package: node-gyp", "runtime"],
  ]);
});
