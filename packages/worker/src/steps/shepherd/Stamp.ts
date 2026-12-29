/**
 * Making commits a worktree is about to push this run's own. Checkouts stamps
 * the commits it pushes with the run's `Upkeep-Run` trailer and refuses one
 * another run stamped (`ForeignCommit`). A held fix's code commits carry the
 * run that made them, and a restacked layer's recreated commits carry the run
 * that first pushed them, so before such a push the trailer of an earlier run
 * is taken off, and the push stamps them as this run's.
 */
import { madeByTrailer } from "@upkeep/api/github/Schema";
import { Effect } from "effect";
import type { Worktree } from "../../checkouts/Checkouts.ts";
import type * as Git from "../../checkouts/Git.ts";
import * as Rewrite from "../../checkouts/rewrite.ts";
import * as Trailer from "../../checkouts/trailer.ts";

/** The message without its trailer, whatever run it names. */
const strip = (message: string) => {
  const lines = message.split("\n");
  const kept = lines.filter((each) => !each.startsWith(`${madeByTrailer}: `));

  return kept.length === lines.length ? message : kept.join("\n").trimEnd();
};

/**
 * Take another run's trailer off the commits the worktree would push, the
 * ones in its history that its base, origin and `exclude` (such as a fork
 * branch's tip) don't have, and write them again
 * from the first. Commits before the first one another run stamped are left
 * as they are, those from it on lose any trailer (the push stamps its head
 * as this run's). Commits already in `moved` are done, and a commit on one of
 * them is written onto its new id. Returns whether another run had stamped
 * any.
 */
export const unstamp = Effect.fnUntraced(function* (
  git: Git.Git,
  worktree: Worktree,
  run: string,
  exclude: ReadonlyArray<string> = [],
  moved: Rewrite.Moved = new Map(),
) {
  const out = yield* git.run(
    [
      "log",
      "--reverse",
      "--topo-order",
      "--format=%H%x1f%B%x1e",
      "HEAD",
      "--not",
      worktree.base,
      "--remotes=origin",
      ...exclude,
    ],
    { cwd: worktree.path },
  );

  const own = out.split("\x1e").flatMap((record) => {
    const [sha = "", body = ""] = record.replace(/^\n/, "").split("\x1f");

    return sha === "" ? [] : [{ sha, run: Trailer.runOf(body) }];
  });

  const left = own.filter((each) => !moved.has(each.sha));

  const first = left.findIndex(
    (each) => each.run !== undefined && each.run !== run,
  );

  const stripped = new Set(
    first === -1 ? [] : left.slice(first).map((each) => each.sha),
  );

  yield* Rewrite.rewrite(
    git,
    worktree.path,
    own.map((each) => each.sha),
    (message, sha) => (stripped.has(sha) ? strip(message) : message),
    moved,
  );

  return stripped.size > 0;
});

/**
 * {@link unstamp} for the worktrees of a stack, bottom first, each on the
 * layer before it in the list. A layer's commits on rewritten ones are written
 * again onto them, and the stack stays a stack.
 */
export const unstampStack = Effect.fnUntraced(function* (
  git: Git.Git,
  worktrees: ReadonlyArray<Worktree>,
  run: string,
) {
  const moved: Rewrite.Moved = new Map();

  for (const worktree of worktrees)
    yield* unstamp(git, worktree, run, [], moved);
});
