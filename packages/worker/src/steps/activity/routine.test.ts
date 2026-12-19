/**
 * Property tests of which commits `activity` folds away as routine: a commit
 * touching only lockfiles, pins or tool versions is routine; one touching
 * source is not, and a commit with the `Upkeep-Run` trailer is Upkeep's own,
 * which its run already logged. Plus the lifted cases of the old watch job.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { routine, trailered, type Touched, webUrl } from "./routine.ts";

const lockfiles = [
  "bun.lock",
  "package-lock.json",
  "go.sum",
  "Cargo.lock",
  "pnpm-lock.yaml",
  ".mise/locks/npm-skills/1.7.6/aube-lock.yaml",
  "packages/api/bun.lockb",
] as const;

const tooling = [
  "mise.toml",
  ".mise.toml",
  ".tool-versions",
  "tooling.yml",
  "renovate.json",
  "packages/app/mise.toml",
] as const;

const pins: ReadonlyArray<Touched> = [
  {
    filename: "packages/api/package.json",
    patch: '@@ -1 +1 @@\n-    "effect": "4.0.0",\n+    "effect": "4.0.1",',
  },
  {
    filename: ".github/workflows/ci.yml",
    patch:
      "@@ -1 +1 @@\n-      - uses: actions/checkout@aaa # v6\n+      - uses: actions/checkout@bbb # v7",
  },
  {
    filename: "omarchy/plugins/agent-checks",
    patch: "@@ -1 +1 @@\n-Subproject commit aaa\n+Subproject commit bbb",
  },
];

const sources = [
  "src/index.ts",
  "app/main.py",
  "cmd/server.go",
  "ui/Panel.qml",
  "web/app.css",
  "README.md",
] as const;

const quiet = gen.oneOf(
  gen.constantFrom(...lockfiles).map((filename): Touched => ({ filename })),
  gen.constantFrom(...tooling).map((filename): Touched => ({ filename })),
  gen.constantFrom(...pins),
);

propTest(
  "a commit touching only lockfiles, pins or tool versions is routine",
  property(gen.array(quiet, { minLength: 1, maxLength: 5 }), (files) => {
    expect(routine(files)).toBe(true);
  }),
);

propTest(
  "a commit touching a source file is not routine, among anything else",
  property(
    gen.array(quiet, { maxLength: 4 }),
    gen.constantFrom(...sources),
    gen.int({ min: 0, max: 4 }),
    (files, source, at, cx) => {
      const index = Math.min(at, files.length);

      const all = [
        ...files.slice(0, index),
        { filename: source },
        ...files.slice(index),
      ];

      cx.collect(files.length === 0 ? "alone" : "among others");

      expect(routine(all)).toBe(false);
      // Not even a bot's: a code change an update needs is a commit of its own
      expect(routine(all, true)).toBe(source === "README.md");
    },
  ),
);

propTest(
  "a commit with no files is never routine",
  property(gen.bool(), (bot) => {
    expect(routine([], bot)).toBe(false);
  }),
);

propTest(
  "a commit is Upkeep's own only when its trailer block carries a run",
  property(
    gen.string({ maxLength: 30 }),
    gen.int({ min: 1, max: 99999 }),
    gen.bool(),
    (subject, run, has) => {
      const body = subject.replaceAll("\n", " ");
      const message = has ? `${body}\n\nUpkeep-Run: run_${run}` : body;

      expect(trailered(message)).toBe(has);
    },
  ),
);

test("a bot's commit is routine unless it touches source code", () => {
  const mirrored = [
    { filename: "upkeep/config.yaml" },
    { filename: "upkeep/CHANGELOG.md" },
  ];

  expect(routine(mirrored)).toBeFalse();
  expect(routine(mirrored, true)).toBeTrue();
  expect(routine([{ filename: "src/index.ts" }], true)).toBeFalse();
});

test("a script change in package.json is not routine", () => {
  expect(
    routine([
      {
        filename: "package.json",
        patch:
          '@@ -1,2 +1,3 @@\n+  "scripts": {\n+    "test": "bun test"\n+  },',
      },
    ]),
  ).toBeFalse();
});

test("a manifest without a diff is not assumed routine", () => {
  expect(routine([{ filename: "package.json" }])).toBeFalse();
});

test("a pin move in a Python requirements file is routine", () => {
  expect(
    routine([
      {
        filename: "connector/python/requirements_test.txt",
        patch:
          "@@ -1,3 +1,3 @@\n mypy==2.4.1\n-pytest-asyncio==1.4.1\n+pytest-asyncio==1.4.1.post1",
      },
    ]),
  ).toBeTrue();
});

const blankPatches = [
  "",
  "@@ -0,0 +0,0 @@",
  "@@ -1 +1 @@\n+ \n- ",
  "similarity index 100%\nrename from old.ts\nrename to new.ts",
] as const;

propTest(
  "a rename, a mode change or a blank diff of any file is never routine",
  property(
    gen.constantFrom(
      "src/index.ts",
      "package.json",
      ".github/workflows/ci.yml",
      "lib/vendor",
    ),
    gen.constantFrom(...blankPatches),
    (filename, patch) => {
      expect(routine([{ filename, patch }])).toBe(false);
      expect(routine([{ filename, patch }, { filename: "bun.lock" }])).toBe(
        false,
      );
    },
  ),
);

test("a submodule move is routine only when its diff names the commits", () => {
  const move = "@@ -1 +1 @@\n-Subproject commit aaa\n+Subproject commit bbb";

  expect(routine([{ filename: "plugins/x", patch: move }])).toBeTrue();
  expect(routine([{ filename: "plugins/x", patch: "" }])).toBeFalse();
});

propTest(
  "a notification's subject opens on github.com, never on the API",
  property(
    gen.constantFrom("timmo001", "home-assistant"),
    gen.constantFrom("upkeep", "core"),
    gen.int({ min: 1, max: 99999 }),
    (owner, repo, number) => {
      const api = `https://api.github.com/repos/${owner}/${repo}`;
      const web = `https://github.com/${owner}/${repo}`;

      expect(webUrl(`${api}/pulls/${number}`)).toBe(`${web}/pull/${number}`);
      expect(webUrl(`${api}/issues/${number}`)).toBe(`${web}/issues/${number}`);
      expect(webUrl(`${web}/pull/${number}`)).toBe(`${web}/pull/${number}`);
    },
  ),
);
