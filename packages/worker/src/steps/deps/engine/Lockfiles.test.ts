/**
 * The versions each lockfile locks a package.json's dependencies at, and the
 * nested bun.lock copies a dedupe drops.
 */
import { expect, test } from "bun:test";
import { dedupeBunLock, nearest, read, relative } from "./Lockfiles.ts";

test("the nearest lockfile pins a package.json, and its workspace path is relative to it", () => {
  const files = new Map([
    ["package-lock.json", ""],
    ["packages/a/package.json", ""],
    ["tools/yarn.lock", ""],
    ["tools/x/package.json", ""],
  ]);

  expect(nearest("packages/a/package.json", files)).toBe("package-lock.json");
  expect(nearest("tools/x/package.json", files)).toBe("tools/yarn.lock");
  expect(relative("packages/a/package.json", "package-lock.json")).toBe(
    "packages/a",
  );
  expect(relative("tools/x/package.json", "tools/yarn.lock")).toBe("x");
  expect(relative("package.json", "package-lock.json")).toBe("");
});

test("uv.lock locks each package at its lowest version, apart from package.json's lockfiles", () => {
  const files = new Map([
    ["bun.lock", ""],
    ["uv.lock", ""],
    ["tools/uv.lock", ""],
    ["tools/pyproject.toml", ""],
    ["app/pyproject.toml", ""],
  ]);

  expect(nearest("tools/package.json", files)).toBe("bun.lock");
  expect(nearest("tools/pyproject.toml", files, ["uv.lock"])).toBe(
    "tools/uv.lock",
  );
  expect(nearest("app/pyproject.toml", files, ["uv.lock"])).toBe("uv.lock");

  const locked = read(
    "uv.lock",
    `version = 1
requires-python = ">=3.14.2"

[[package]]
name = "numpy"
version = "2.10.0"
resolution-markers = ["python_full_version >= '3.15'"]

[[package]]
name = "numpy"
version = "2.9.1"
resolution-markers = ["python_full_version < '3.15'"]

[[package]]
name = "typing-extensions"
version = "4.15.0.post1"

[[package]]
name = "project"
source = { virtual = "." }
`,
  );

  expect(locked?.("", "project.dependencies", "NumPy", "")).toBe("2.9.1");
  expect(locked?.("", "project.dependencies", "typing_extensions", "")).toBe(
    "4.15.0.post1",
  );
});

const bunLock = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "root", "devDependencies": { "prettier": "^3.0.0", }, },
    "packages/a": { "name": "@x/a", "dependencies": { "effect": "^4.0.0", "semver": "^7.5.0", }, },
  },
  "packages": {
    "@x/a": ["@x/a@workspace:packages/a"],
    "effect": ["effect@4.1.2", "", {}, "sha512-a"],
    "@x/a/effect": ["effect@4.0.6", "", {}, "sha512-b"],
    "prettier": ["prettier@3.9.10", "", {}, "sha512-c"],
    "semver": ["semver@7.6.0", "", {}, "sha512-d"],
  }
}`;

test("bun.lock locks a workspace's own copy over the hoisted one", () => {
  const locked = read("bun.lock", bunLock);

  expect(locked?.("packages/a", "dependencies", "effect", "^4.0.0")).toBe(
    "4.0.6",
  );
  expect(locked?.("packages/a", "dependencies", "semver", "^7.5.0")).toBe(
    "7.6.0",
  );
  expect(locked?.("", "devDependencies", "prettier", "^3.0.0")).toBe("3.9.10");
  expect(locked?.("", "dependencies", "missing", "^1.0.0")).toBeUndefined();
});

// After a bump moved @codemirror/view on: the old copy stays under
// CodeMirror's own packages, and only older copies whose range takes the new
// one go
const bumpedLock = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "root", "dependencies": { "@x/ui": "0.53.0", }, },
    "packages/a": { "name": "@x/a", "dependencies": { "effect": "^4.0.0", }, },
  },
  "packages": {
    "@codemirror/language": ["@codemirror/language@6.13.1", "", { "dependencies": { "@codemirror/view": "^6.23.0" } }, "sha512-a"],
    "@codemirror/search": ["@codemirror/search@6.7.3", "", { "dependencies": { "@codemirror/view": "^6.37.0" } }, "sha512-b"],
    "@codemirror/view": ["@codemirror/view@6.44.2", "", {}, "sha512-c"],
    "@x/a": ["@x/a@workspace:packages/a"],
    "@x/ui": ["@x/ui@0.53.0", "", { "dependencies": { "@codemirror/view": "6.44.2", "old": "^1.0.0" } }, "sha512-d"],
    "effect": ["effect@4.1.2", "", {}, "sha512-e"],
    "old": ["old@1.2.0", "", { "dependencies": { "@codemirror/view": "~6.30.0" } }, "sha512-f"],
    "types": ["types@1.0.0", "", { "dependencies": { "@codemirror/view": "*" } }, "sha512-j"],
    "@codemirror/language/@codemirror/view": ["@codemirror/view@6.44.1", "", {}, "sha512-g"],
    "@codemirror/search/@codemirror/view": ["@codemirror/view@6.44.1", "", {}, "sha512-g"],
    "@x/a/effect": ["effect@4.0.6", "", {}, "sha512-h"],
    "old/@codemirror/view": ["@codemirror/view@6.30.4", "", {}, "sha512-i"],
    "types/@codemirror/view": ["@codemirror/view@6.45.0", "", {}, "sha512-k"],
  }
}`;

test("bun.lock drops the nested copies the shared copy takes the range of", () => {
  const { dropped, text } = dedupeBunLock(bumpedLock);

  expect(dropped).toEqual([
    "@codemirror/language/@codemirror/view",
    "@codemirror/search/@codemirror/view",
  ]);
  expect(text).not.toContain("6.44.1");
  expect(text).toContain('"old/@codemirror/view"');
  expect(text).toContain('"@x/a/effect"');
  expect(text).toContain('"types/@codemirror/view"');
  expect(dedupeBunLock(text).dropped).toEqual([]);
});

const pnpmLock = `lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      prettier:
        specifier: ^3.0.0
        version: 3.9.10

  packages/a:
    dependencies:
      '@astrojs/check':
        specifier: ^0.9.0
        version: 0.9.4(typescript@5.9.3)

packages:

  prettier@3.9.10:
    resolution: {integrity: sha512-c}
`;

test("pnpm-lock.yaml locks each importer by type, without its peers", () => {
  const locked = read("pnpm-lock.yaml", pnpmLock);

  expect(locked?.("", "devDependencies", "prettier", "^3.0.0")).toBe("3.9.10");
  expect(
    locked?.("packages/a", "dependencies", "@astrojs/check", "^0.9.0"),
  ).toBe("0.9.4");
  expect(
    locked?.("packages/a", "devDependencies", "@astrojs/check", "^0.9.0"),
  ).toBeUndefined();
});

const packageLock = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    "": { name: "root", workspaces: ["packages/*"] },
    "node_modules/a": { resolved: "packages/a", link: true },
    "node_modules/semver": { version: "7.6.0" },
    "packages/a/node_modules/semver": { version: "6.3.1" },
    "node_modules/lru-cache": { version: "6.0.0" },
  },
});

test("package-lock.json locks a workspace's nested copy, then the hoisted one", () => {
  const locked = read("package-lock.json", packageLock);

  expect(locked?.("packages/a", "dependencies", "semver", "^6.0.0")).toBe(
    "6.3.1",
  );
  expect(locked?.("packages/a", "dependencies", "lru-cache", "^6.0.0")).toBe(
    "6.0.0",
  );
  expect(locked?.("", "dependencies", "semver", "^7.5.0")).toBe("7.6.0");
});

const yarnClassic = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


"@babel/core@^7.0.0", "@babel/core@^7.1.0":
  version "7.26.0"
  resolved "https://registry.yarnpkg.com/@babel/core/-/core-7.26.0.tgz"

semver@^7.5.0:
  version "7.8.6"
  resolved "https://registry.yarnpkg.com/semver/-/semver-7.8.6.tgz"
`;

const yarnBerry = `__metadata:
  version: 10
  cacheKey: 10c0

"semver@npm:^7.5.0, semver@npm:^7.6.0":
  version: 7.8.6
  resolution: "semver@npm:7.8.6"

"t@workspace:.":
  version: 0.0.0-use.local
  resolution: "t@workspace:."
`;

test("yarn.lock locks each name and range, in Yarn 1 and Berry", () => {
  const classic = read("yarn.lock", yarnClassic);
  const berry = read("yarn.lock", yarnBerry);

  expect(classic?.("", "dependencies", "@babel/core", "^7.1.0")).toBe("7.26.0");
  expect(classic?.("", "dependencies", "semver", "^7.5.0")).toBe("7.8.6");
  expect(berry?.("", "dependencies", "semver", "^7.6.0")).toBe("7.8.6");
  expect(berry?.("", "dependencies", "semver", "^7.4.0")).toBeUndefined();
});
