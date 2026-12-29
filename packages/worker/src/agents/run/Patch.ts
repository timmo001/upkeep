/**
 * A worktree's change as the text a review item stores and lands from:
 * `git format-patch --stdout` of the commits after `from` (the worktree's
 * base by default), with binary files in full so `git am` can apply it.
 */
import { maxPatchBytes } from "@upkeep/api/held/Schema";
import { capPatch } from "@upkeep/api/held/patch";
import { Effect, Result } from "effect";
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

/**
 * Whether the worktree's tip no longer holds `base`, the commit its change was
 * made on, as after a rebase: a change that only a force push lands. Fails with
 * what Git said when it can't tell.
 */
export const rewrittenSince = (git: Git.Git, path: string, base: string) =>
  git
    .attempt(["merge-base", "--is-ancestor", base, "HEAD"], { cwd: path })
    .pipe(
      Effect.map((found) =>
        found.exitCode > 1
          ? Result.fail(`${found.stdout}\n${found.stderr}`)
          : Result.succeed(found.exitCode === 1),
      ),
    );

/**
 * Whether the worktree's own commits after `base`, those the remote didn't
 * already have, hold a merge: a change that a patch can't carry, as it can't a
 * rebase. Fails with what Git said when it can't tell.
 */
export const mergedSince = (git: Git.Git, path: string, base: string) =>
  git
    .attempt(
      [
        "rev-list",
        "--merges",
        "--max-count=1",
        "HEAD",
        "--not",
        base,
        "--remotes=origin",
      ],
      { cwd: path },
    )
    .pipe(
      Effect.map((found) =>
        found.exitCode !== 0
          ? Result.fail(`${found.stdout}\n${found.stderr}`)
          : Result.succeed(found.stdout.trim() !== ""),
      ),
    );

/**
 * The patch as a review item stores it, to spread into the detail: cut by the
 * server's own rule (`capPatch`) here, so a large change doesn't cross the
 * connection whole (Bun closes a WebSocket on a message over 16 MiB), and
 * marked partial when it was cut, so landing uses the kept worktree.
 */
export const storedPatch = (
  patch: string,
): { readonly patch: string; readonly partial?: true } => {
  const capped = capPatch(patch);

  return capped.partial
    ? { patch: capped.patch, partial: true }
    : { patch: capped.patch };
};

/** What `diffOf` gives: the diff, or nothing to spread. */
export interface SavedDiff {
  readonly diff?: string;
}

const none: SavedDiff = {};

/** A diff as the item keeps it: empty when it has nothing or is over the cap, which a cut diff wouldn't match. */
export const savedDiff = (diff: string): SavedDiff =>
  diff.trim() === "" || new TextEncoder().encode(diff).length > maxPatchBytes
    ? none
    : { diff };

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
      Effect.map(savedDiff),
      Effect.orElseSucceed(() => none),
    );
