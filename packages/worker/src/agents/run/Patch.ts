/**
 * A worktree's change as the text a review item stores and lands from:
 * `git format-patch --stdout` of the commits after `from` (the worktree's
 * base by default), with binary files in full so `git am` can apply it.
 */
import type { Worktree } from "../../checkouts/Checkouts.ts";
import type * as Git from "../../checkouts/Git.ts";

export const patchOf = (
  git: Git.Git,
  worktree: Worktree,
  from: string = worktree.base,
  to = "HEAD",
) =>
  git.run(["format-patch", "--stdout", "--binary", `${from}..${to}`], {
    cwd: worktree.path,
  });
