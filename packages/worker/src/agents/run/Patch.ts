/**
 * A worktree's change as the text a review item stores and lands from:
 * `git format-patch --stdout` of the commits after `from` (the worktree's
 * base by default), with binary files in full so `git am` can apply it.
 */
import { maxPatchBytes } from "@upkeep/api/held/Schema";
import { Effect } from "effect";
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

/** What `diffOf` gives: the diff, or nothing to spread. */
export interface SavedDiff {
  readonly diff?: string;
}

const none: SavedDiff = {};

/**
 * The same change as one unified diff (`git diff from to`), for a review
 * item's `diff`: the Inbox's guided review wants one diff whose files are
 * each named once, which several commits' mail can't give. It's the object to
 * spread into the detail: empty when the change is empty or over the cap,
 * since a cut diff wouldn't match the guide made from it, and when git can't
 * make it, as the patch is what the item needs.
 */
export const diffOf = (
  git: Git.Git,
  worktree: Worktree,
  from: string = worktree.base,
  to = "HEAD",
) =>
  git
    .run(
      [
        "-c",
        "core.quotepath=off",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        from,
        to,
      ],
      { cwd: worktree.path },
    )
    .pipe(
      Effect.map((diff) =>
        diff.trim() === "" ||
        new TextEncoder().encode(diff).length > maxPatchBytes
          ? none
          : ({ diff } satisfies SavedDiff),
      ),
      Effect.orElseSucceed(() => none),
    );
