/**
 * What `Rebase.inspect` makes of an agent's rebase, over real git in a
 * throwaway repository: a clean catch-up onto a moved parent is clean, and a
 * resolved conflict, an edited or reworded commit, a dropped or added one, a
 * rebase that didn't reach the parent's tip and one left with uncommitted
 * changes are not. What it keeps for a review is the parent's commits picked
 * up, a count of the replayed commits that didn't change, and the range-diff
 * of only those that did.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- fixtures need synchronous real git and files, outside the code under test */
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { writeFileSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { Sha } from "@upkeep/api/ids";
import { Effect, FileSystem, Schema } from "effect";
import type { Worktree } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import {
  removeRoot,
  repoSlug,
  sh,
  tempRoot,
  tryGit,
} from "../../checkouts/testing.ts";
import { describe, inspect } from "./Rebase.ts";

const sha = Schema.decodeUnknownSync(Sha);

let root = "";
let repo = "";
let tip = "";

setDefaultTimeout(30_000);

const commit = (file: string, content: string, message: string) => {
  writeFileSync(`${repo}/${file}`, content);
  sh(repo, ["add", "-A"]);
  sh(repo, ["commit", "--quiet", "-m", message]);
};

/**
 * `main` with a seed, a follower branch with three own commits (the last
 * touches the seed's file) made on it, then `main` moving on by two commits,
 * the second touching that same file. The checkout is on the follower, which
 * the agent is about to rebase; `tip` is where it was.
 */
beforeEach(() => {
  root = tempRoot();
  repo = `${root}/repo`;

  sh(root, ["init", "--quiet", "-b", "main", repo]);
  commit("base.txt", "one\ntwo\nthree\n", "Seed");
  sh(repo, ["checkout", "--quiet", "-b", "follower"]);
  commit("a.txt", "a\n", "Own one");
  commit("b.txt", "b\n", "Own two");
  commit("base.txt", "one\ntwo\nthree\nown\n", "Own three");

  tip = sh(repo, ["rev-parse", "HEAD"]);

  sh(repo, ["checkout", "--quiet", "main"]);
  commit("p.txt", "p\n", "Parent one");
  commit("base.txt", "one\ntwo\nthree\nparent\n", "Parent two");
  sh(repo, ["update-ref", "refs/remotes/origin/main", "main"]);
  sh(repo, ["checkout", "--quiet", "follower"]);
});

afterEach(() => removeRoot(root));

const worktree = (): Worktree => ({
  repo: repoSlug("acme/a"),
  path: repo,
  base: sha(tip),
  ref: "follower",
  branch: "follower",
  remoteTip: sha(tip),
});

const read = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const git = yield* Git.make;
      const fs = yield* FileSystem.FileSystem;

      return yield* inspect(git, fs, worktree(), "main");
    }).pipe(Effect.provide(BunServices.layer)),
  );

/** Rebases onto `main`, leaving the conflict in `base.txt` to be resolved by hand. */
const rebase = (...args: ReadonlyArray<string>) =>
  tryGit(repo, ["rebase", "--quiet", ...args, "main"]);

/** The rebase's conflict, resolved the way an agent would. */
const resolve = () => {
  writeFileSync(`${repo}/base.txt`, "one\ntwo\nthree\nparent\nown\n");
  sh(repo, ["add", "base.txt"]);
  sh(repo, ["-c", "core.editor=true", "rebase", "--continue"]);
};

const subjects = (commits: ReadonlyArray<{ readonly subject: string }>) =>
  commits.map((each) => each.subject);

/** Takes the branch back to before its third commit, which conflicts with the parent's second, so what's left rebases without one. */
const withoutThird = () => {
  sh(repo, ["reset", "--quiet", "--hard", `${tip}~1`]);
  tip = sh(repo, ["rev-parse", "HEAD"]);
};

test("a rebase that only moves the branch's commits onto the parent's new tip is clean, and nothing in it is shown", async () => {
  withoutThird();

  expect(rebase()).toBe(0);

  const seen = await read();

  expect(seen.clean).toBe(true);
  expect(seen.patch).toBe("");
  expect(seen.rebase).toMatchObject({
    parent: "main",
    replayed: 2,
    unchanged: 2,
    changed: [],
    added: [],
    dropped: [],
  });
  expect(subjects(seen.rebase.picked)).toEqual(["Parent one", "Parent two"]);
  expect(seen.rebase.to).toBe(sh(repo, ["rev-parse", "main"]));
  expect(seen.rebase.from).toBe(sh(repo, ["rev-parse", "main~2"]));
});

test("a rebase whose conflict was resolved is not clean, and shows only that commit's range-diff", async () => {
  expect(rebase()).not.toBe(0);
  resolve();

  const seen = await read();

  expect(seen.clean).toBe(false);
  expect(seen.rebase.unchanged).toBe(2);
  expect(subjects(seen.rebase.changed.map((each) => each.now))).toEqual([
    "Own three",
  ]);
  expect(seen.rebase.added).toEqual([]);
  expect(seen.rebase.dropped).toEqual([]);

  // The one file is the commit that changed; the unchanged ones aren't in it
  expect(seen.patch).toContain("diff --git a/");
  expect(seen.patch.match(/^diff --git /gm)).toHaveLength(1);
  expect(seen.patch).toContain(" Own three b/");
  expect(seen.patch).not.toContain("Own one");
  expect(seen.patch).not.toContain("a.txt");
  expect(seen.patch).toContain("+ parent");
});

test("an edit an agent made to a replayed commit is not clean", async () => {
  withoutThird();

  expect(rebase()).toBe(0);

  writeFileSync(`${repo}/b.txt`, "b, edited\n");
  sh(repo, ["add", "-A"]);
  sh(repo, ["commit", "--quiet", "--amend", "--no-edit"]);

  const seen = await read();

  expect(seen.clean).toBe(false);
  expect(subjects(seen.rebase.changed.map((each) => each.now))).toEqual([
    "Own two",
  ]);
  expect(seen.rebase.unchanged).toBe(1);
  expect(seen.patch).toContain("+b, edited");
});

test("a reworded commit is not clean, though its patch is as it was", async () => {
  withoutThird();

  expect(rebase()).toBe(0);
  sh(repo, ["commit", "--quiet", "--amend", "-m", "Own two, said another way"]);

  const seen = await read();

  expect(seen.clean).toBe(false);
  expect(seen.rebase.changed).toHaveLength(1);
});

test("a commit the rebase dropped is not clean, and is shown as dropped", async () => {
  withoutThird();

  expect(
    tryGit(repo, ["rebase", "--quiet", "--onto", "main", `${tip}~1`]),
  ).toBe(0);

  const seen = await read();

  expect(seen.clean).toBe(false);
  expect(subjects(seen.rebase.dropped)).toEqual(["Own one"]);
  expect(seen.rebase.unchanged).toBe(1);
  expect(seen.patch).toContain("(dropped)");
});

test("a commit the agent added is not clean, and is shown as added", async () => {
  withoutThird();

  expect(rebase()).toBe(0);
  commit("extra.txt", "extra\n", "Agent's extra");

  const seen = await read();

  expect(seen.clean).toBe(false);
  expect(subjects(seen.rebase.added)).toEqual(["Agent's extra"]);
  expect(seen.rebase.unchanged).toBe(2);
  expect(seen.patch).toContain("(added)");
  expect(seen.patch).toContain("+extra");
});

test("a rebase that stopped short of the parent's tip says so, and picks up only what it reached", async () => {
  withoutThird();

  expect(tryGit(repo, ["rebase", "--quiet", "main~1"])).toBe(0);

  const seen = await read();

  expect(seen.clean).toBe(false);
  expect(seen.rebase.changed).toEqual([]);
  expect(seen.reasons).toEqual([
    "It stops 1 commit short of main's current tip.",
  ]);
  expect(seen.rebase.to).toBe(sh(repo, ["rev-parse", "main~1"]));
  expect(subjects(seen.rebase.picked)).toEqual(["Parent one"]);
});

test("a rebase left with uncommitted changes is not clean, and says why", async () => {
  withoutThird();

  expect(rebase()).toBe(0);
  writeFileSync(`${repo}/b.txt`, "b, not committed\n");

  const seen = await read();

  expect(seen.clean).toBe(false);
  expect(seen.reasons).toEqual([
    "Tracked files in the checkout have changes that aren't committed.",
  ]);
});

test("dropped commits are told apart: the parent's own, the bot's regenerate commits, and the rest", async () => {
  withoutThird();

  // The parent gets the same patch as "Own one" by itself, and the branch has a bot commit to regenerate
  sh(repo, ["checkout", "--quiet", "main"]);
  commit("a.txt", "a\n", "Same as Own one, made upstream");
  sh(repo, ["update-ref", "refs/remotes/origin/main", "main"]);
  sh(repo, ["checkout", "--quiet", "follower"]);
  commit("page.txt", "page\n", "Regenerate the page");
  commit("c.txt", "c\n", "Own four");
  tip = sh(repo, ["rev-parse", "HEAD"]);

  // The rebase keeps "Own two" and "Own four": git drops "Own one" by itself (the parent has its patch), and the agent drops the bot's commit
  expect(rebase()).toBe(0);
  expect(
    tryGit(repo, ["rebase", "--quiet", "--onto", "HEAD~2", "HEAD~1", "HEAD"]),
  ).toBe(0);

  const seen = await read();

  expect(seen.rebase.droppedUpstream).toBe(1);
  expect(seen.rebase.droppedRegenerate).toBe(1);
  expect(seen.rebase.dropped).toEqual([]);
  expect(seen.rebase.unchanged).toBe(2);

  // Nothing is left to show: both drops are explained
  expect(seen.patch).toBe("");

  const text = describe(seen.rebase);

  expect(text).toContain(
    "the parent already has them with the same patch: 1 commit",
  );
  expect(text).toContain("regenerate commits the parent rebuilds: 1 commit");
  expect(text).not.toContain("nothing says why");
});

test("what a rebase did is said in a few lines", async () => {
  expect(rebase()).not.toBe(0);
  resolve();

  const text = describe((await read()).rebase);

  expect(text).toContain("Caught up with 2 commits from main.");
  expect(text).not.toContain("Parent one");
  expect(text).toContain("2 of 3 replayed commits unchanged, 1 changed.");
});
