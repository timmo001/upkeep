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
import * as Trailer from "../../checkouts/trailer.ts";

const tip = (git: Git.Git, cwd: string) =>
  git.run(["rev-parse", "HEAD"], { cwd }).pipe(Effect.map((out) => out.trim()));

/** Whether `ancestor` is in the history of the worktree's HEAD. */
const within = (git: Git.Git, cwd: string, ancestor: string) =>
  git
    .attempt(["merge-base", "--is-ancestor", ancestor, "HEAD"], { cwd })
    .pipe(Effect.map((out) => out.exitCode === 0));

// Runs after each commit of the rebase: takes the trailer off, whatever run it names
const strip = [
  `git log -1 --format=%B | grep -q '^${madeByTrailer}: ' || exit 0`,
  'file="$(git rev-parse --git-dir)/upkeep-message"',
  `git log -1 --format=%B | grep -v '^${madeByTrailer}: ' > "$file"`,
  'git commit --quiet --amend --allow-empty -F "$file"',
].join("; ");

/**
 * Take another run's trailer off the commits the worktree would push, the
 * ones in its history that its base, origin and `exclude` (such as a fork
 * branch's tip) don't have, and rewrite them
 * from the first. Commits before the first one another run stamped are left
 * as they are, those from it on lose any trailer (the push stamps its head
 * as this run's). Returns whether anything was rewritten.
 */
export const unstamp = Effect.fnUntraced(function* (
  git: Git.Git,
  worktree: Worktree,
  run: string,
  exclude: ReadonlyArray<string> = [],
) {
  const out = yield* git.run(
    [
      "log",
      "--reverse",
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

  const first = own.find((each) => each.run !== undefined && each.run !== run);

  if (first === undefined) return false;

  const parents = (yield* git.run(
    ["rev-list", "--parents", "-n", "1", first.sha],
    { cwd: worktree.path },
  ))
    .trim()
    .split(" ");

  yield* git
    .run(
      [
        "-c",
        "core.editor=true",
        "rebase",
        "--quiet",
        "--rebase-merges",
        ...(parents.length > 1 ? [`${first.sha}^`] : ["--root"]),
        "--exec",
        strip,
      ],
      { cwd: worktree.path },
    )
    .pipe(
      Effect.tapError(() =>
        git.attempt(["rebase", "--abort"], { cwd: worktree.path }),
      ),
    );

  return true;
});

/**
 * {@link unstamp} for the worktrees of a stack, bottom first, each on the
 * layer before it in the list. Rewriting a layer's commits changes its head,
 * so the next worktree is moved onto it, and the stack stays a stack.
 */
export const unstampStack = Effect.fnUntraced(function* (
  git: Git.Git,
  worktrees: ReadonlyArray<Worktree>,
  run: string,
) {
  let below: { readonly from: string; readonly to: string } | undefined;

  for (const worktree of worktrees) {
    const before = yield* tip(git, worktree.path);

    if (
      below !== undefined &&
      below.from !== below.to &&
      (yield* within(git, worktree.path, below.from))
    )
      yield* git
        .run(
          [
            "-c",
            "core.editor=true",
            "rebase",
            "--quiet",
            "--onto",
            below.to,
            below.from,
          ],
          {
            cwd: worktree.path,
          },
        )
        .pipe(
          Effect.tapError(() =>
            git.attempt(["rebase", "--abort"], { cwd: worktree.path }),
          ),
        );

    yield* unstamp(git, worktree, run);

    below = { from: before, to: yield* tip(git, worktree.path) };
  }
});
