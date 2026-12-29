/**
 * `Stamp`'s taking of another run's trailer off the commits a push would
 * carry, over a real repository: only the earlier run's commits are
 * rewritten, a merge is kept as a merge, and a stack's later layers follow
 * the rewritten one.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real git and files, outside the code under test */
import { writeFileSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { Sha } from "@upkeep/api/ids";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, Exit, Schema } from "effect";
import type { Worktree } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import {
  removeRoot,
  repoSlug,
  sh,
  tempRoot,
  tryGit,
} from "../../checkouts/testing.ts";
import * as Stamp from "./Stamp.ts";

let root = "";

beforeEach(() => {
  root = tempRoot();
  sh(root, ["init", "--quiet", "-b", "main"]);
});

afterEach(() => removeRoot(root));

const commit = (file: string, message: string) => {
  writeFileSync(`${root}/${file}`, `${file}\n`);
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

const messages = (from: string) =>
  sh(root, ["log", "--format=%B%x1e", `${from}..HEAD`])
    .split("\x1e")
    .map((each) => each.trim())
    .filter((each) => each !== "");

const unstamp = (base: string, run: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const git = yield* Git.make;

      return yield* Stamp.unstamp(git, worktreeAt(base), run);
    }).pipe(Effect.provide(BunServices.layer)),
  );

test("another run's trailer is taken off and this run's own stays", async () => {
  const base = commit("a.txt", "A");

  commit("b.txt", "B\n\nUpkeep-Run: run_new");
  commit("c.txt", "C\n\nUpkeep-Run: run_old");
  commit("d.txt", "D");

  expect(await unstamp(base, "run_new")).toBe(true);

  const [d, c, b] = messages(base);

  expect(b).toBe("B\n\nUpkeep-Run: run_new");
  expect(c).toBe("C");
  expect(d).toBe("D");
});

test("nothing is rewritten when no commit is another run's", async () => {
  const base = commit("a.txt", "A");
  const tip = commit("b.txt", "B\n\nUpkeep-Run: run_new");

  expect(await unstamp(base, "run_new")).toBe(false);
  expect(sh(root, ["rev-parse", "HEAD"])).toBe(tip);
});

test("a line of the message that only starts like the trailer is left in it", async () => {
  const base = commit("a.txt", "A");

  commit(
    "b.txt",
    "B\n\nUpkeep-Run: is what a push carries.\nMore words.\n\nUpkeep-Run: run_old",
  );

  expect(await unstamp(base, "run_new")).toBe(true);
  expect(messages(base)).toEqual([
    "B\n\nUpkeep-Run: is what a push carries.\nMore words.",
  ]);
});

test("a trailer in another letter case or spacing is taken off", async () => {
  const base = commit("a.txt", "A");

  commit("b.txt", "B\n\nupkeep-run:  run_old");

  expect(await unstamp(base, "run_new")).toBe(true);
  expect(messages(base)).toEqual(["B"]);
});

test("a HEAD that moves while commits are written again fails it, and is left where it went", async () => {
  const base = commit("a.txt", "A");

  commit("b.txt", "B\n\nUpkeep-Run: run_old");

  let meanwhile = "";

  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const git = yield* Git.make;

      return yield* Stamp.unstamp(
        {
          ...git,
          run: (args, options) =>
            git.run(args, options).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (args[0] === "commit-tree")
                    meanwhile = commit("c.txt", "Meanwhile");
                }),
              ),
            ),
        },
        worktreeAt(base),
        "run_new",
      );
    }).pipe(Effect.provide(BunServices.layer)),
  );

  expect(Exit.isFailure(exit)).toBe(true);
  expect(sh(root, ["rev-parse", "HEAD"])).toBe(meanwhile);
});

/**
 * `main` moving on by several commits, one writing `file` as the checked-out
 * branch did, and merged into it with the conflict resolved. Origin has `main`.
 */
const mergeMovedMain = (file: string) => {
  const branch = sh(root, ["rev-parse", "--abbrev-ref", "HEAD"]);

  sh(root, ["checkout", "--quiet", "main"]);
  commit("m.txt", "Main moves");
  commit("n.txt", "Main moves again");
  writeFileSync(`${root}/${file}`, "main's\n");
  sh(root, ["add", "-A"]);
  sh(root, ["commit", "--quiet", "-m", "Main writes it too"]);

  const main = sh(root, ["rev-parse", "HEAD"]);

  sh(root, ["update-ref", "refs/remotes/origin/main", main]);
  sh(root, ["checkout", "--quiet", branch]);
  tryGit(root, ["merge", "--no-ff", "--no-commit", main]);
  writeFileSync(`${root}/${file}`, "both\n");
  sh(root, ["add", "-A"]);
  sh(root, ["commit", "--quiet", "-m", "Merge main"]);

  return main;
};

test("an agent's merge of the base branch is written again with what follows it, and the base is left alone", async () => {
  const base = commit("a.txt", "A");

  sh(root, ["checkout", "--quiet", "-b", "fix"]);
  commit("f.txt", "Fix\n\nUpkeep-Run: run_old");

  const main = mergeMovedMain("f.txt");

  commit("g.txt", "More\n\nUpkeep-Run: run_old");

  const tree = sh(root, ["rev-parse", "HEAD^{tree}"]);

  expect(await unstamp(base, "run_new")).toBe(true);

  expect(messages(main)).toEqual(["More", "Merge main", "Fix"]);
  expect(sh(root, ["rev-parse", "HEAD~1^2"])).toBe(main);
  expect(sh(root, ["rev-parse", "HEAD^{tree}"])).toBe(tree);
  expect(sh(root, ["status", "--porcelain"])).toBe("");
});

test("a stack's later layer is written again onto a lower layer that holds a merge of the base", async () => {
  const base = commit("a.txt", "A");

  sh(root, ["checkout", "--quiet", "-b", "lower"]);
  commit("l.txt", "Lower\n\nUpkeep-Run: run_old");

  const main = mergeMovedMain("l.txt");

  sh(root, ["checkout", "--quiet", "-b", "upper"]);
  commit("u.txt", "Upper\n\nUpkeep-Run: run_new");
  sh(root, ["checkout", "--quiet", "lower"]);

  const upperPath = `${root}-upper`;

  sh(root, ["worktree", "add", "--quiet", "--detach", upperPath, "upper"]);

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const git = yield* Git.make;

        yield* Stamp.unstampStack(
          git,
          [worktreeAt(base), { ...worktreeAt(base), path: upperPath }],
          "run_new",
        );
      }).pipe(Effect.provide(BunServices.layer)),
    );

    const lowerTip = sh(root, ["rev-parse", "HEAD"]);

    expect(sh(root, ["log", "-1", "--format=%B"])).toBe("Merge main");
    expect(messages(main)).toEqual(["Merge main", "Lower"]);
    expect(
      sh(upperPath, ["log", "--format=%B", `${main}..HEAD`]),
    ).not.toContain("run_old");
    expect(sh(upperPath, ["rev-parse", "HEAD~1"])).toBe(lowerTip);
    // This run's own stays, though it sits on what was another run's
    expect(sh(upperPath, ["log", "-1", "--format=%B"])).toBe(
      "Upper\n\nUpkeep-Run: run_new",
    );
  } finally {
    removeRoot(upperPath);
  }
});
