/**
 * Making commits a worktree is about to push this run's own. Checkouts stamps
 * the commits it pushes with the run's `Upkeep-Run` trailer and refuses one
 * another run stamped (`ForeignCommit`). A held fix's code commits carry the
 * run that made them, and a restacked layer's recreated commits carry the run
 * that first pushed them, so before such a push the trailer of an earlier run
 * is taken off, and the push stamps them as this run's.
 */
import { Effect } from "effect";
import type { Worktree } from "../../checkouts/Checkouts.ts";
import type * as Git from "../../checkouts/Git.ts";
import * as Rewrite from "../../checkouts/rewrite.ts";
import * as Trailer from "../../checkouts/trailer.ts";

/** A worktree's HEAD and its own commits below it, oldest first, with the run that stamped each. */
const listOwn = Effect.fnUntraced(function* (
  git: Git.Git,
  worktree: Worktree,
  exclude: ReadonlyArray<string>,
) {
  const head = (yield* git.run(["rev-parse", "HEAD"], {
    cwd: worktree.path,
  })).trim();

  const out = yield* git.run(
    [
      "log",
      "--reverse",
      "--topo-order",
      "--format=%H%x1f%B%x1e",
      head,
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

  return { path: worktree.path, head, own };
});

/** Every worktree's commits are written before any HEAD moves, so a failure leaves them all as they were. */
const unstampAll = Effect.fnUntraced(function* (
  git: Git.Git,
  worktrees: ReadonlyArray<Worktree>,
  run: string,
  exclude: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
) {
  const listed = yield* Effect.forEach(worktrees, (worktree) =>
    listOwn(git, worktree, exclude),
  );

  const moved: Rewrite.Moved = new Map();
  const written: Array<{ path: string; from: string; to: string }> = [];
  let found = false;

  for (const { path, head, own } of listed) {
    const left = own.filter((each) => !moved.has(each.sha));

    const first = left.findIndex(
      (each) => each.run !== undefined && each.run !== run,
    );

    const stripped = new Set(
      first === -1 ? [] : left.slice(first).map((each) => each.sha),
    );

    found ||= stripped.size > 0;

    const to = yield* Rewrite.rewrite(
      git,
      path,
      head,
      own.map((each) => each.sha),
      // The push that follows signs the run's own
      new Set(),
      (message, sha) =>
        stripped.has(sha) ? Trailer.without(message) : message,
      moved,
      env,
    );

    written.push({ path, from: head, to });
  }

  for (const each of written)
    yield* Rewrite.move(git, each.path, each.from, each.to);

  return found;
});

/**
 * Take another run's trailer off the commits the worktree would push, the
 * ones in its history that its base, origin and `exclude` (such as a fork
 * branch's tip) don't have, and write them again
 * from the first, as the committer `env` names. Commits before the first one
 * another run stamped are left as they are, those from it on lose any trailer
 * (the push stamps its head as this run's). Returns whether another run had
 * stamped any.
 */
export const unstamp = (
  git: Git.Git,
  worktree: Worktree,
  run: string,
  exclude: ReadonlyArray<string> = [],
  env: Readonly<Record<string, string>> = {},
) => unstampAll(git, [worktree], run, exclude, env);

/**
 * {@link unstamp} for the worktrees of a stack, bottom first, each on the
 * layer before it in the list. A layer's commits on rewritten ones are written
 * again onto them, and the stack stays a stack.
 */
export const unstampStack = (
  git: Git.Git,
  worktrees: ReadonlyArray<Worktree>,
  run: string,
  env: Readonly<Record<string, string>> = {},
) => unstampAll(git, worktrees, run, [], env);
