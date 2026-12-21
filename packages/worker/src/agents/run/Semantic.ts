/**
 * A worktree's change as sem-jiff reads it, for a review item's `semantic`:
 * each changed file sem-jiff reads, on both sides of the change (a rename's
 * old path too), with both whole texts read by `git show` from the worktree.
 * Like `diffOf`, it's the object to spread into the detail, and empty when
 * sem-jiff read none of the files, when more than `maxSemanticFiles` of them
 * are readable, when the texts are over the review's cap (the sheet then
 * draws the plain line diff), and when git can't read them.
 */
import {
  maxSemanticBytes,
  maxSemanticFiles,
  type SemanticFile,
} from "@upkeep/api/held/Schema";
import { Effect } from "effect";
import type { Worktree } from "../../checkouts/Checkouts.ts";
import type * as Git from "../../checkouts/Git.ts";
import * as SemanticDiff from "../../steps/shepherd/SemanticDiff.ts";

/** What `semanticOf` gives: the semantic diffs, or nothing to spread. */
export interface SavedSemantic {
  readonly semantic?: ReadonlyArray<SemanticFile>;
}

const none: SavedSemantic = {};

/** A file changed on both sides: its path before the change, and after. */
export interface Changed {
  readonly oldPath: string;
  readonly path: string;
}

/**
 * The files `git diff --name-status -z --find-renames` says were modified or
 * renamed, so on both sides; an added, deleted or copied file has nothing to
 * compare.
 */
export const changedFilesOf = (listed: string): ReadonlyArray<Changed> => {
  const tokens = listed.split("\0");
  const files: Array<Changed> = [];
  let at = 0;

  while (at < tokens.length) {
    const status = tokens[at] ?? "";
    const renamed = status.startsWith("R");
    const paths = renamed || status.startsWith("C") ? 2 : 1;
    const [first, second] = tokens.slice(at + 1, at + 1 + paths);

    if (status === "M" && first !== undefined) {
      files.push({ oldPath: first, path: first });
    }

    if (renamed && first !== undefined && second !== undefined) {
      files.push({ oldPath: first, path: second });
    }

    at += status === "" ? 1 : 1 + paths;
  }

  return files;
};

/**
 * The files of `git diff --name-status -z --find-renames` that sem-jiff reads
 * and that changed on both sides, or none when there are more than
 * `maxSemanticFiles`: a change that big has no semantic diffs, as a part of
 * it would show some files semantically and the rest plainly.
 */
export const readableFilesOf = (listed: string): ReadonlyArray<Changed> => {
  const files = changedFilesOf(listed).filter((file) =>
    SemanticDiff.reads(file.path),
  );

  return files.length > maxSemanticFiles ? [] : files;
};

/** Whether the semantic diffs fit what a review's detail keeps: `maxSemanticBytes` as JSON. */
export const withinCap = (files: ReadonlyArray<SemanticFile>) =>
  new TextEncoder().encode(JSON.stringify(files)).length <= maxSemanticBytes;

const read = Effect.fnUntraced(function* (
  git: Git.Git,
  worktree: Worktree,
  from: string,
  to: string,
) {
  const cwd = worktree.path;

  const listed = yield* git.run(
    ["diff", "--name-status", "-z", "--find-renames", from, to],
    { cwd },
  );

  const files = readableFilesOf(listed);

  const found = yield* Effect.forEach(
    files,
    (file) =>
      Effect.gen(function* () {
        const oldText = yield* git.run(["show", `${from}:${file.oldPath}`], {
          cwd,
        });

        const newText = yield* git.run(["show", `${to}:${file.path}`], {
          cwd,
        });

        const semantic = yield* SemanticDiff.semanticOf(
          file.path,
          oldText,
          newText,
        );

        return semantic === undefined
          ? []
          : [
              {
                ...semantic,
                path: file.path,
                oldPath: file.oldPath,
                oldText,
                newText,
              } satisfies SemanticFile,
            ];
      }).pipe(Effect.orElseSucceed(() => [])),
    { concurrency: 4 },
  );

  const all = found.flat();

  return all.length === 0 || !withinCap(all)
    ? none
    : ({ semantic: all } satisfies SavedSemantic);
});

export const semanticOf = (
  git: Git.Git,
  worktree: Worktree,
  from: string = worktree.base,
  to = "HEAD",
) => read(git, worktree, from, to).pipe(Effect.orElseSucceed(() => none));
