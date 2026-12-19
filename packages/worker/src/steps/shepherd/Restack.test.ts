/**
 * `Restack`'s reapplying of a held fix, and moving a layer's local branch,
 * over a real repository: a fix with a merge of its base branch is taken as
 * it is when its branch hasn't moved and refused when it has, and a layer
 * can't be moved while the worktree has it checked out.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real git and files, outside the code under test */
import { writeFileSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, Exit, type Layer } from "effect";
import * as Git from "../../checkouts/Git.ts";
import { removeRoot, sh, tempRoot } from "../../checkouts/testing.ts";
import * as Restack from "./Restack.ts";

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

const ctx = Effect.gen(function* () {
  return {
    git: yield* Git.make,
    cwd: root,
    prefix: "upkeep/run_1/",
  } satisfies Restack.Ctx;
});

const run = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof BunServices.layer>>,
) => Effect.runPromiseExit(effect.pipe(Effect.provide(BunServices.layer)));

const parents = (sha: string) =>
  sh(root, ["rev-list", "--parents", "-n", "1", sha]).split(" ").slice(1);

/** `a` on main, then a fix off it that merged a moved main and added a commit. */
const heldFixWithMerge = () => {
  const start = commit("a.txt", "A");

  sh(root, ["checkout", "--quiet", "-b", "fix"]);
  commit("f.txt", "Fix");
  sh(root, ["checkout", "--quiet", "main"]);

  const moved = commit("m.txt", "Main moves");

  sh(root, ["checkout", "--quiet", "fix"]);
  sh(root, ["merge", "--quiet", "--no-ff", "-m", "Merge main", moved]);

  const tip = commit("g.txt", "More");

  return { start, moved, tip };
};

test("a fix with a merge is taken as it is when its branch hasn't moved", async () => {
  const { start, tip } = heldFixWithMerge();

  const result = await run(
    Effect.gen(function* () {
      const context = yield* ctx;

      return yield* Restack.reapply(context, start, tip, start, []);
    }),
  );

  expect(Exit.isSuccess(result)).toBe(true);
  expect(sh(root, ["rev-parse", "HEAD"])).toBe(tip);
  expect(sh(root, ["rev-list", "--merges", "--count", tip])).toBe("1");
});

test("a fix with a merge is refused when its branch has moved, not pushed without it", async () => {
  const { start, tip } = heldFixWithMerge();

  sh(root, ["checkout", "--quiet", "-b", "elsewhere", start]);

  const onto = commit("o.txt", "Someone pushes");

  const result = await run(
    Effect.gen(function* () {
      const context = yield* ctx;

      return yield* Restack.reapply(context, onto, tip, start, []);
    }),
  );

  expect(Exit.isFailure(result)).toBe(true);
  expect(JSON.stringify(result)).toContain("ReapplyFailed");
  expect(sh(root, ["rev-parse", "HEAD"])).toBe(onto);
});

test("a fix without a merge is carried onto a branch that has moved", async () => {
  const start = commit("a.txt", "A");

  sh(root, ["checkout", "--quiet", "-b", "fix"]);

  const tip = commit("f.txt", "Fix");

  sh(root, ["checkout", "--quiet", "-b", "elsewhere", start]);

  const onto = commit("o.txt", "Someone pushes");

  const result = await run(
    Effect.gen(function* () {
      const context = yield* ctx;

      return yield* Restack.reapply(context, onto, tip, start, []);
    }),
  );

  expect(Exit.isSuccess(result)).toBe(true);
  expect(parents(sh(root, ["rev-parse", "HEAD"]))).toEqual([onto]);
  expect(sh(root, ["log", "-1", "--format=%s"])).toBe("Fix");
});

test("a layer's local branch can only be moved once the worktree has let go of it", async () => {
  const start = commit("a.txt", "A");
  const next = commit("b.txt", "B");

  sh(root, ["update-ref", "refs/remotes/origin/layer", start]);

  const moved = await run(
    Effect.gen(function* () {
      const context = yield* ctx;

      yield* Restack.branchOff(context, ["layer"]);
      sh(root, ["checkout", "--quiet", "upkeep/run_1/layer"]);

      const blocked = yield* Effect.exit(
        Restack.advance(context, "layer", next),
      );

      yield* Restack.detachAt(context, "layer");
      yield* Restack.advance(context, "layer", next);

      return {
        blocked: Exit.isFailure(blocked),
        tip: yield* Restack.tipOf(context, "layer"),
      };
    }),
  );

  expect(Exit.isSuccess(moved)).toBe(true);
  expect(Exit.isSuccess(moved) ? moved.value : undefined).toEqual({
    blocked: true,
    tip: next,
  });
});
