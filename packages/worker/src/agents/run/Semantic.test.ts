/**
 * A worktree's semantic diffs for a review item, over a real repository: the
 * files sem-jiff reads and that changed on both sides come with both whole
 * texts as git has them (a rename's old path too), the cap on what a detail
 * keeps is exact, and the list git gives is read the way `-z` writes it.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real git and files, outside the code under test */
import { writeFileSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import {
  maxSemanticBytes,
  maxSemanticFiles,
  type SemanticFile,
} from "@upkeep/api/held/Schema";
import { Sha } from "@upkeep/api/ids";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import type { Worktree } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import { removeRoot, repoSlug, sh, tempRoot } from "../../checkouts/testing.ts";
import {
  changedFilesOf,
  readableFilesOf,
  semanticOf,
  withinCap,
} from "./Semantic.ts";

let root = "";

beforeEach(() => {
  root = tempRoot();
  sh(root, ["init", "--quiet", "-b", "main"]);
});

afterEach(() => removeRoot(root));

const write = (file: string, text: string) =>
  writeFileSync(`${root}/${file}`, text);

const commit = (message: string) => {
  sh(root, ["add", "-A"]);
  sh(root, ["commit", "--quiet", "-m", message]);

  return sh(root, ["rev-parse", "HEAD"]);
};

const worktreeAt = (base: string): Worktree => ({
  repo: repoSlug("acme/widgets"),
  path: root,
  base: Schema.decodeUnknownSync(Sha)(base),
  ref: "main",
});

test("the files changed on both sides are read from the worktree with both whole texts, a rename's old path too", async () => {
  const kept = "export const kept = 1;\n";
  const before = "export const price = (n: number) => n * 2;\n";
  const after = "export const price = (n: number) => n * 3;\n";

  const lines = Array.from(
    { length: 12 },
    (_, n) => `export const line${n} = () => ${n};`,
  );

  const moved = `${lines.join("\n")}\nexport const label = () => 'old';\n`;
  const renamed = `${lines.join("\n")}\nexport const label = () => 'new';\n`;

  write("kept.ts", kept);
  write("price.ts", before);
  write("old name.ts", moved);
  write("notes.md", "one\n");
  write("gone.ts", "export const gone = 1;\n");

  const base = commit("Base");

  write("price.ts", after);
  sh(root, ["mv", "old name.ts", "new name.ts"]);
  write("new name.ts", renamed);
  write("notes.md", "two\n");
  write("added.ts", "export const added = 1;\n");
  sh(root, ["rm", "--quiet", "gone.ts"]);
  commit("Change");

  const saved = await Effect.runPromise(
    Effect.gen(function* () {
      const git = yield* Git.make;

      return yield* semanticOf(git, worktreeAt(base));
    }).pipe(Effect.provide(BunServices.layer)),
  );

  const found = saved.semantic ?? [];

  expect(found.map((file) => file.path).toSorted()).toEqual([
    "new name.ts",
    "price.ts",
  ]);

  const price = found.find((file) => file.path === "price.ts");
  const label = found.find((file) => file.path === "new name.ts");

  expect(price).toMatchObject({
    oldPath: "price.ts",
    oldText: before,
    newText: after,
  });

  expect(label).toMatchObject({
    oldPath: "old name.ts",
    oldText: moved,
    newText: renamed,
  });

  expect(price?.operations.length).toBeGreaterThan(0);
  expect(withinCap(found)).toBe(true);
});

test("a change sem-jiff reads none of has nothing to spread", async () => {
  write("notes.md", "one\n");

  const base = commit("Base");

  write("notes.md", "two\n");
  commit("Change");

  const saved = await Effect.runPromise(
    Effect.gen(function* () {
      const git = yield* Git.make;

      return yield* semanticOf(git, worktreeAt(base));
    }).pipe(Effect.provide(BunServices.layer)),
  );

  expect(saved).toEqual({});
});

test("more readable files than the cap has no semantic diffs at all, never the first of them", async () => {
  const names = Array.from(
    { length: maxSemanticFiles + 1 },
    (_, n) => `f${n}.ts`,
  );

  for (const name of names) write(name, "export const n = 1;\n");

  const base = commit("Base");

  for (const name of names) write(name, "export const n = 2;\n");

  commit("Change");

  const saved = await Effect.runPromise(
    Effect.gen(function* () {
      const git = yield* Git.make;

      return yield* semanticOf(git, worktreeAt(base));
    }).pipe(Effect.provide(BunServices.layer)),
  );

  expect(saved).toEqual({});
});

test("a change with exactly the cap's readable files keeps them, one more and none, and a file sem-jiff doesn't read isn't counted", () => {
  const listed = (count: number) =>
    [
      ...Array.from({ length: count }, (_, n) => ["M", `f${n}.ts`]),
      ["M", "notes.md"],
    ]
      .flat()
      .join("\0");

  expect(readableFilesOf(listed(maxSemanticFiles))).toHaveLength(
    maxSemanticFiles,
  );

  expect(readableFilesOf(listed(maxSemanticFiles + 1))).toEqual([]);
});

test("git's NUL-separated list gives modified and renamed files, never an added, deleted or copied one", () => {
  expect(
    changedFilesOf(
      [
        "M",
        "a b.ts",
        "A",
        "added.ts",
        "D",
        "gone.ts",
        "R087",
        "old é.ts",
        "new é.ts",
        "C100",
        "from.ts",
        "copy.ts",
        "M",
        "last.ts",
        "",
      ].join("\0"),
    ),
  ).toEqual([
    { oldPath: "a b.ts", path: "a b.ts" },
    { oldPath: "old é.ts", path: "new é.ts" },
    { oldPath: "last.ts", path: "last.ts" },
  ]);
});

test("the cap on a review's semantic text is exact, counted in the bytes of its JSON", () => {
  const file = (text: string): SemanticFile => ({
    path: "a.ts",
    oldPath: "a.ts",
    oldText: text,
    newText: "",
    patch: "",
    operations: [],
    folds: [],
    read: 0,
    skim: 0,
  });

  const empty = new TextEncoder().encode(JSON.stringify([file("")])).length;

  // Two bytes each, so a multi-byte character counts as bytes, not characters
  const fits = "é".repeat((maxSemanticBytes - empty) / 2);

  expect(withinCap([file(fits)])).toBe(true);
  expect(withinCap([file(`${fits}a`)])).toBe(false);
  expect(withinCap([file(fits.slice(1))])).toBe(true);
});
