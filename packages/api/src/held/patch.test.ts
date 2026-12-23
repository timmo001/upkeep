/**
 * Properties of the review patch cap and of splitting a patch into its files.
 * Whatever Held stores never passes the limit, and a patch that fits, with no
 * binary file in it, is stored as it came. The files are the distinct paths in
 * the order they first appear, with their lines counted, whatever git did to
 * their names: every file `git format-patch` writes appears exactly once, and
 * one whose name can't be read still gets a panel.
 */
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { capPatch, filesOf } from "./patch.ts";

const sha = "0123456789abcdef0123456789abcdef01234567";

const fileGen = gen.record({
  name: gen.int({ min: 0, max: 20 }),
  body: gen.string({ maxLength: 60 }),
  binary: gen.bool(0.2),
});

const patchGen = gen.array(
  gen.record({
    subject: gen.string({ maxLength: 20 }),
    files: gen.array(fileGen, { maxLength: 5 }),
  }),
  { maxLength: 4 },
);

const render = (
  commits: ReadonlyArray<{
    subject: string;
    files: ReadonlyArray<{ name: number; body: string; binary: boolean }>;
  }>,
) =>
  commits
    .map(
      (commit) =>
        `From ${sha} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x${commit.subject.replaceAll("\n", " ")}\n\n` +
        commit.files
          .map(
            (file) =>
              `diff --git a/f${file.name} b/f${file.name}\n` +
              (file.binary
                ? "GIT binary patch\nliteral 0\n"
                : `+${file.body.replaceAll("\n", "\n+")}\n`),
          )
          .join(""),
    )
    .join("");

const bytesOf = (text: string) => new TextEncoder().encode(text).length;

propTest(
  "the stored patch never passes the limit, and is partial when it was cut",
  property(
    gen.record({ commits: patchGen, limit: gen.int({ min: 0, max: 400 }) }),
    ({ commits, limit }) => {
      const whole = render(commits);
      const capped = capPatch(whole, limit);

      expect(bytesOf(capped.patch)).toBeLessThanOrEqual(limit);

      if (capped.patch !== whole) expect(capped.partial).toBe(true);
    },
  ),
);

propTest(
  "a patch with no binary file that fits the limit is kept whole",
  property(
    gen.array(
      gen.record({
        subject: gen.string({ maxLength: 20 }),
        files: gen.array(
          gen.record({
            name: gen.int({ min: 0, max: 20 }),
            body: gen.string({ maxLength: 60 }),
            binary: gen.constant(false),
          }),
          { maxLength: 5 },
        ),
      }),
      { maxLength: 4 },
    ),
    (commits) => {
      const whole = render(commits);

      expect(capPatch(whole, bytesOf(whole))).toEqual({
        patch: whole,
        partial: false,
      });
    },
  ),
);

const paths = ["a.ts", "src/b.ts", "docs/c.md", "d e.txt"] as const;

/** One commit's change to one file: the lines it adds and removes. */
const edit = gen.tuple(
  gen.int({ min: 0, max: paths.length - 1 }),
  gen.int({ min: 0, max: 4 }),
  gen.int({ min: 0, max: 4 }),
);

const madeGen = gen.array(gen.array(edit, { minLength: 1, maxLength: 4 }), {
  minLength: 1,
  maxLength: 3,
});

const shaOf = (index: number) =>
  String(index + 1)
    .repeat(40)
    .slice(0, 40);

type Made = ReadonlyArray<ReadonlyArray<readonly [number, number, number]>>;

const patchOf = (made: Made) =>
  made
    .map((files, index) =>
      [
        `From ${shaOf(index)} Mon Sep 17 00:00:00 2001`,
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
  property(madeGen, (made) => {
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
      expect(file.warning).toBeUndefined();
      expect(file.patch.startsWith(`diff --git a/${file.path} `)).toBe(true);
      expect(file.patch).not.toMatch(/^From [0-9a-f]{40} /m);
      expect(file.patch).not.toContain("\n-- \n");
      expect(file.patch).not.toContain("Subject: [PATCH");
    }
  }),
);

/** Parts of a path that make git quote it, split it where a header guess would, or start it like an option. */
const parts = [
  "a",
  "café",
  'q"uote',
  "back\\slash",
  "tab\there",
  "-dash",
  "sp ace",
  "x b",
  "日本語",
  "new\nline",
  " lead",
  "end ",
] as const;

const nameGen = gen.array(gen.int({ min: 0, max: parts.length - 1 }), {
  minLength: 1,
  maxLength: 3,
});

const nameOf = (at: ReadonlyArray<number>) =>
  `${at.map((each) => parts[each] ?? "").join("/")}.txt`;

const git = (cwd: string, ...args: Array<string>) =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      maxBuffer: 1 << 26,
      env: {
        PATH: process.env.PATH ?? "",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
      },
    },
  );

/** The patch `git format-patch` writes for one commit adding `names` and a second moving each into a directory named "r b". */
const formatted = (names: ReadonlyArray<string>, quotepath: boolean) => {
  const root = mkdtempSync(join(tmpdir(), "upkeep-patch-"));

  try {
    git(root, "init", "--quiet");
    git(root, "commit", "--quiet", "--allow-empty", "-m", "start");

    const base = git(root, "rev-parse", "HEAD").trim();

    names.forEach((each, index) => {
      mkdirSync(dirname(join(root, each)), { recursive: true });
      writeFileSync(
        join(root, each),
        `first line of ${index}\nsecond line of ${index}\n`,
      );
    });
    git(root, "add", "-A");
    git(root, "commit", "--quiet", "-m", "add");

    for (const each of names) {
      mkdirSync(join(root, "r b", dirname(each)), { recursive: true });
      renameSync(join(root, each), join(root, "r b", each));
    }

    git(root, "add", "-A");
    git(root, "commit", "--quiet", "-m", "move");

    return git(
      root,
      "-c",
      `core.quotepath=${quotepath}`,
      "format-patch",
      "--stdout",
      base,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

propTest(
  "every file git writes into a patch appears once with its real name, quoted or not",
  { maxRuns: 15, timeout: 20_000 },
  property(
    gen.array(nameGen, { minLength: 1, maxLength: 4 }),
    gen.bool(),
    (picked, quotepath) => {
      const names = [...new Set(picked.map(nameOf))];

      const files = filesOf(formatted(names, quotepath));

      expect(files.filter(({ warning }) => warning !== undefined)).toEqual([]);
      expect(files.map(({ path }) => path).sort()).toEqual(
        [...names, ...names.map((each) => `${each} \u2192 r b/${each}`)].sort(),
      );
    },
  ),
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
    to: "logo.png",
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
  expect(file?.to).toBe("new.ts");
  expect(filesOf("")).toEqual([]);
});

test("a file whose header can't be read is a panel of its own, never dropped", () => {
  const files = filesOf(
    [
      "diff --git a/fine.ts b/fine.ts\n+++ b/fine.ts\n@@ -0,0 +1 @@\n+x",
      'diff --git "a/\\377.txt" "b/\\377.txt"\nnew file mode 100644\n',
      "diff --git something git never wrote\n",
      'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\nnew file mode 100644\n',
    ].join("\n"),
  );

  expect(files.map(({ path }) => path)).toEqual([
    "fine.ts",
    'diff --git "a/\\377.txt" "b/\\377.txt"',
    "diff --git something git never wrote",
    "café.txt",
  ]);
  expect(files.map(({ warning }) => warning !== undefined)).toEqual([
    false,
    true,
    true,
    false,
  ]);
  expect(files.map(({ to }) => to)).toEqual([
    "fine.ts",
    undefined,
    undefined,
    "café.txt",
  ]);
});
