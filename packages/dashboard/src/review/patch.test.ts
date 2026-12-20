/**
 * Properties of splitting a review's `git format-patch` text into its files:
 * the files are the distinct paths in the order they first appear, each with
 * the lines its commits added and removed to it, no mail header or signature
 * ends up in a panel, and a file the server's cap left out says so.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { filesOf } from "./patch.ts";

const paths = ["a.ts", "src/b.ts", "docs/c.md", "d e.txt"] as const;

/** One commit's change to one file: the lines it adds and removes. */
const edit = gen.tuple(
  gen.int({ min: 0, max: paths.length - 1 }),
  gen.int({ min: 0, max: 4 }),
  gen.int({ min: 0, max: 4 }),
);

const commits = gen.array(gen.array(edit, { minLength: 1, maxLength: 4 }), {
  minLength: 1,
  maxLength: 3,
});

const sha = (index: number) =>
  String(index + 1)
    .repeat(40)
    .slice(0, 40);

type Commits = ReadonlyArray<ReadonlyArray<readonly [number, number, number]>>;

const patchOf = (made: Commits) =>
  made
    .map((files, index) =>
      [
        `From ${sha(index)} Mon Sep 17 00:00:00 2001`,
        "From: Test <test@example.com>",
        `Subject: [PATCH ${index + 1}/${made.length}] Change ${index}`,
        "",
        "+ not a hunk line: a message may say anything",
        "---",
        ` ${files.length} files changed`,
        "",
        ...files.flatMap(([at, added, removed]) => {
          const path = paths[at] ?? "";

          return [
            `diff --git a/${path} b/${path}`,
            "index 1111111..2222222 100644",
            `--- a/${path}`,
            `+++ b/${path}`,
            `@@ -1,${removed} +1,${added} @@`,
            ...Array.from({ length: removed }, (_, line) => `-old ${line}`),
            ...Array.from({ length: added }, (_, line) => `+new ${line}`),
          ];
        }),
        "-- ",
        "2.43.0",
        "",
      ].join("\n"),
    )
    .join("\n");

propTest(
  "the files are the distinct paths in first-seen order, with their lines counted",
  property(commits, (made) => {
    const seen: Array<string> = [];

    for (const files of made)
      for (const [at] of files) {
        const path = paths[at] ?? "";

        if (!seen.includes(path)) seen.push(path);
      }

    const files = filesOf(patchOf(made));

    expect(files.map(({ path }) => path)).toEqual(seen);

    for (const file of files) {
      const own = made
        .flat()
        .filter(([at]) => paths[at] === file.path)
        .reduce(
          (sum, [, added, removed]) => ({
            added: sum.added + added,
            removed: sum.removed + removed,
          }),
          { added: 0, removed: 0 },
        );

      expect({ added: file.added, removed: file.removed }).toEqual(own);
      expect(file.patch.startsWith(`diff --git a/${file.path} `)).toBe(true);
      expect(file.patch).not.toMatch(/^From [0-9a-f]{40} /m);
      expect(file.patch).not.toContain("\n-- \n");
      expect(file.patch).not.toContain("Subject: [PATCH");
    }
  }),
);

test("a file the cap left out has its note and no lines", () => {
  const [file] = filesOf(
    [
      "From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001",
      "Subject: [PATCH] Add an image",
      "",
      "---",
      "diff --git a/logo.png b/logo.png",
      "# Upkeep kept none of this file: 9000 bytes, binary",
      "-- ",
      "2.43.0",
      "",
    ].join("\n"),
  );

  expect(file).toEqual({
    path: "logo.png",
    patch: expect.stringContaining("diff --git a/logo.png b/logo.png"),
    added: 0,
    removed: 0,
    note: "9000 bytes, binary",
  });
});

test("a rename names both paths, and an empty patch has no files", () => {
  const [file] = filesOf(
    "diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n",
  );

  expect(file?.path).toBe("old.ts \u2192 new.ts");
  expect(filesOf("")).toEqual([]);
});
