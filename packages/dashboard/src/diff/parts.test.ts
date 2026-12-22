/**
 * Properties of how a diff splits into files for `<upkeep-diff>`: every file
 * comes out once, in order, with the lines it adds and removes counted, and
 * its fold starts open exactly when it's small and not generated, whether the
 * diff has `diff --git` headers or only `---` and `+++` ones.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { openUpTo, partsOf } from "./parts.ts";

const names = ["a.ts", "src/b.ts", "docs/c.md", "bun.lock", "tests/x.snap"];

const files = gen.array(
  gen.record({
    name: gen.constantFrom(...names),
    added: gen.int(0, 200),
    removed: gen.int(0, 200),
  }),
  { minLength: 1, maxLength: 5 },
);

const body = (added: number, removed: number) => [
  `@@ -1,${removed} +1,${added} @@`,
  ...Array.from({ length: removed }, (_, n) => `-old ${n}`),
  ...Array.from({ length: added }, (_, n) => `+new ${n}`),
];

const withHeaders = (name: string, added: number, removed: number) =>
  [
    `diff --git a/${name} b/${name}`,
    `--- a/${name}`,
    `+++ b/${name}`,
    ...body(added, removed),
    "",
  ].join("\n");

const bare = (name: string, added: number, removed: number) =>
  [`--- a/${name}`, `+++ b/${name}`, ...body(added, removed), ""].join("\n");

/** The files with each name once, in the order it first appears. */
const unique = <T extends { readonly name: string }>(all: ReadonlyArray<T>) => [
  ...new Map(all.map((each) => [each.name, each])).values(),
];

for (const [kind, write] of [
  ["headers", withHeaders],
  ["no headers", bare],
] as const)
  propTest(
    `a diff with ${kind} splits into each file once, counted, open when small`,
    property(files, (all) => {
      const each = unique(all);

      const parts = partsOf(
        each.map((file) => write(file.name, file.added, file.removed)).join(""),
      );

      expect(parts.map((part) => part.name)).toEqual(
        each.map((file) => file.name),
      );

      expect(
        parts.map(({ additions, deletions }) => ({ additions, deletions })),
      ).toEqual(
        each.map((file) => ({
          additions: file.added,
          deletions: file.removed,
        })),
      );

      expect(parts.map((part) => part.open)).toEqual(
        each.map(
          (file) =>
            file.added + file.removed <= openUpTo &&
            !/\.(lock|snap)$/.test(file.name),
        ),
      );
    }),
  );

test("a renamed file is named old to new and found by its new path", () => {
  const [part, kept] = partsOf(
    [
      "diff --git a/old name.ts b/new name.ts",
      "similarity index 90%",
      "rename from old name.ts",
      "rename to new name.ts",
      "--- a/old name.ts",
      "+++ b/new name.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
      withHeaders("kept.ts", 1, 1),
    ].join("\n"),
  );

  expect(part?.name).toBe("old name.ts \u2192 new name.ts");
  expect(part?.path).toBe("new name.ts");
  expect(kept?.name).toBe("kept.ts");
  expect(kept?.path).toBe("kept.ts");
});

test("a hunk's last, blank, context line is kept", () => {
  const ending = ["@@ -1,2 +1,2 @@", "-a", "+b", " ", ""].join("\n");

  for (const headers of ["diff --git a/a.md b/a.md\n", ""]) {
    const [part] = partsOf(`${headers}--- a/a.md\n+++ b/a.md\n${ending}`);

    expect(part?.patch.endsWith("+b\n \n")).toBe(true);
  }
});

propTest(
  "a diff with no name in it is called what it's told",
  property(gen.int(0, 9), gen.int(0, 9), (added, removed) => {
    const [part] = partsOf(body(added, removed).join("\n"), "the page");

    expect(part?.name).toEqual("the page");
    expect(part?.additions).toEqual(added);
    expect(part?.deletions).toEqual(removed);
  }),
);

propTest(
  "a format-patch's mail between commits is never counted as a change",
  property(files, (all) => {
    const mail = (file: (typeof all)[number], at: number) =>
      [
        `From ${"a".repeat(39)}${at} Mon Sep 17 00:00:00 2001`,
        "Subject: [PATCH] a change",
        "",
        "---",
        ` ${file.name} | 1 +`,
        "",
        withHeaders(file.name, file.added, file.removed),
        "-- ",
        "2.43.0",
        "",
        "",
      ].join("\n");

    const parts = partsOf(all.map(mail).join(""));

    expect(parts.reduce((sum, part) => sum + part.additions, 0)).toEqual(
      all.reduce((sum, file) => sum + file.added, 0),
    );

    expect(parts.reduce((sum, part) => sum + part.deletions, 0)).toEqual(
      all.reduce((sum, file) => sum + file.removed, 0),
    );
  }),
);
