/**
 * A swap counts as contained in a package, or in origin/main, when its commit
 * is an ancestor or when it was rebased: every commit it has beyond the
 * merge-base is patch-equivalent to one in the package. Real git, in a
 * temporary repository that rebases a commit, and in this repository for the
 * two swaps that were rebased before they were pushed (skipped where those
 * commits aren't in the clone, such as CI's).
 */
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// lib.ts reads HOME once when it loads, so it loads against a throwaway one
const realHome = process.env["HOME"];

process.env["HOME"] = mkdtempSync(join(tmpdir(), "upkeep-contained-home-"));

const { containmentIn, must, run } = await import("./lib.ts");

process.env["HOME"] = realHome;

const repo = mkdtempSync(join(tmpdir(), "upkeep-contained-"));
const git = async (...args: ReadonlyArray<string>) =>
  (
    await must(
      [
        "git",
        "-C",
        repo,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { env: { GIT_CONFIG_GLOBAL: "/dev/null" } },
    )
  ).trim();

const commitFile = async (name: string) => {
  writeFileSync(join(repo, name), name);
  await git("add", name);
  await git("commit", "-m", name);

  return git("rev-parse", "HEAD");
};

await git("init", "-b", "main");
const base = await commitFile("base");
const mine = await commitFile("mine");
await git("checkout", "-b", "package", base);
await commitFile("theirs");
await git("cherry-pick", mine);
const pushed = await git("rev-parse", "HEAD");
await git("checkout", "-b", "unrelated", base);
const other = await commitFile("other");

test("an ancestor is contained", async () => {
  expect((await containmentIn(["-C", repo], base, pushed))._tag).toBe(
    "Ancestor",
  );
});

test("a commit rebased onto the package is contained, though not an ancestor", async () => {
  expect(
    (
      await run([
        "git",
        "-C",
        repo,
        "merge-base",
        "--is-ancestor",
        mine,
        pushed,
      ])
    ).code,
  ).toBe(1);
  expect((await containmentIn(["-C", repo], mine, pushed))._tag).toBe(
    "Equivalent",
  );
});

test("a commit the package has no equivalent of is missing, counting what's missing", async () => {
  expect(await containmentIn(["-C", repo], other, pushed)).toEqual({
    _tag: "Missing",
    unmatched: 1,
  });
});

test("a commit git doesn't know is unknown", async () => {
  expect((await containmentIn(["-C", repo], "f".repeat(40), pushed))._tag).toBe(
    "Unknown",
  );
});

const known = async (sha: string) =>
  (await run(["git", "cat-file", "-e", `${sha}^{commit}`])).code === 0;

const pairs = [
  { swapped: "4c22b26", pushed: "a9a8d566" },
  { swapped: "32548b9", pushed: "816f4c5" },
];

for (const pair of pairs) {
  test.skipIf(!(await known(pair.swapped)) || !(await known(pair.pushed)))(
    `swap ${pair.swapped} was rebased as ${pair.pushed} in this repository`,
    async () => {
      expect(
        (
          await run([
            "git",
            "merge-base",
            "--is-ancestor",
            pair.swapped,
            pair.pushed,
          ])
        ).code,
      ).toBe(1);
      expect((await containmentIn([], pair.swapped, pair.pushed))._tag).toBe(
        "Equivalent",
      );
    },
  );
}
