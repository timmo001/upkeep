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
import { Effect, Schema } from "effect";
import type { Worktree } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import { removeRoot, repoSlug, sh, tempRoot } from "../../checkouts/testing.ts";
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

test("a merge of the base branch stays a merge when what follows it is rewritten", async () => {
  const base = commit("a.txt", "A");

  sh(root, ["checkout", "--quiet", "-b", "fix"]);
  commit("f.txt", "Fix\n\nUpkeep-Run: run_old");
  sh(root, ["checkout", "--quiet", "main"]);

  const moved = commit("m.txt", "Main moves");

  sh(root, ["checkout", "--quiet", "fix"]);
  sh(root, ["merge", "--quiet", "--no-ff", "-m", "Merge main", moved]);
  commit("g.txt", "More");

  expect(await unstamp(base, "run_new")).toBe(true);

  expect(sh(root, ["rev-list", "--merges", "--count", `${base}..HEAD`])).toBe(
    "1",
  );
  expect(sh(root, ["log", "--format=%B", `${base}..HEAD`])).not.toContain(
    "run_old",
  );
  expect(sh(root, ["ls-tree", "--name-only", "HEAD"]).split("\n")).toContain(
    "m.txt",
  );
});

test("a stack's later layer is moved onto the layer below it once that is rewritten", async () => {
  const base = commit("a.txt", "A");

  commit("l.txt", "Lower\n\nUpkeep-Run: run_old");
  sh(root, ["branch", "lower"]);
  commit("u.txt", "Upper");
  sh(root, ["branch", "upper"]);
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

    expect(sh(root, ["log", "-1", "--format=%B"])).toBe("Lower");
    expect(
      sh(upperPath, ["log", "--format=%B", `${base}..HEAD`]),
    ).not.toContain("run_old");
    expect(sh(upperPath, ["rev-parse", "HEAD~1"])).toBe(lowerTip);
    expect(sh(upperPath, ["log", "-1", "--format=%s"])).toBe("Upper");
  } finally {
    removeRoot(upperPath);
  }
});
