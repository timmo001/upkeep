/**
 * What an agent's rebase of a followed branch did, read off its worktree: the
 * parent's commits it picked up, and how each replayed commit compares with
 * the one it replaces (`git range-diff`). A rebase is clean when the branch now
 * sits on the parent's tip and every replayed commit has the patch it had, with
 * none dropped or added, so nothing the agent did needs a look. Anything else
 * is shown as only what differs: the range-diff of each commit that changed,
 * was added or dropped, as one unified diff whose files are those commits, the
 * form a review's patch and its sheet already draw.
 */
import type { ReviewCommit, ReviewRebase } from "@upkeep/api/held/Schema";
import { Effect, FileSystem } from "effect";
import type { Worktree } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";

export interface Inspection {
  /** Nothing in the rebase needs a look: it can land as it is. */
  readonly clean: boolean;
  readonly rebase: ReviewRebase;
  /** The range-diffs of what changed, one file each; empty when nothing did. */
  readonly patch: string;
}

const remoteOf = (branch: string) => `refs/remotes/origin/${branch}`;

const short = (sha: string) => sha.slice(0, 8);

const list = Effect.fnUntraced(function* (
  git: Git.Git,
  cwd: string,
  range: string,
  merges: boolean,
) {
  const out = yield* git.run(
    [
      "log",
      "--reverse",
      "--format=%H%x1f%s",
      ...(merges ? [] : ["--no-merges"]),
      range,
    ],
    { cwd },
  );

  return out.split("\n").flatMap((line): Array<ReviewCommit> => {
    const [sha = "", subject = ""] = line.split("\x1f");

    return sha === "" ? [] : [{ sha, subject }];
  });
});

const revOf = (git: Git.Git, cwd: string, rev: string) =>
  git
    .run(["rev-parse", "--verify", `${rev}^{commit}`], { cwd })
    .pipe(Effect.map((out) => out.trim()));

const mergeBase = (git: Git.Git, cwd: string, a: string, b: string) =>
  git.run(["merge-base", a, b], { cwd }).pipe(Effect.map((out) => out.trim()));

const mergesIn = (git: Git.Git, cwd: string, range: string) =>
  git
    .run(["rev-list", "--merges", "--count", range], { cwd })
    .pipe(Effect.map((out) => Number(out.trim())));

/** One line of `git range-diff --no-patch`: which of the old and new commits pair up, and whether the patch changed. */
const pairLine =
  /^\s*(-|\d+):\s+(?:-+|[0-9a-f]+)\s+([=!<>])\s+(-|\d+):\s+(?:-+|[0-9a-f]+)\s/;

interface Pairs {
  readonly unchanged: number;
  readonly changed: ReadonlyArray<{
    readonly was: ReviewCommit;
    readonly now: ReviewCommit;
  }>;
  readonly added: ReadonlyArray<ReviewCommit>;
  readonly dropped: ReadonlyArray<ReviewCommit>;
}

/** Pairs the replayed commits with the ones they replace, by `git range-diff`'s own matching. */
const pairs = Effect.fnUntraced(function* (
  git: Git.Git,
  cwd: string,
  was: {
    readonly range: string;
    readonly commits: ReadonlyArray<ReviewCommit>;
  },
  now: {
    readonly range: string;
    readonly commits: ReadonlyArray<ReviewCommit>;
  },
) {
  // range-diff refuses an empty range, and then nothing pairs up anyway
  if (was.commits.length === 0 || now.commits.length === 0)
    return {
      unchanged: 0,
      changed: [],
      added: now.commits,
      dropped: was.commits,
    } satisfies Pairs;

  const out = yield* git.run(
    [
      "range-diff",
      "--no-color",
      "--no-patch",
      // a conflict's resolution can rewrite a small commit past what the default
      // takes for the same one, which would show as a drop and an add
      "--creation-factor=999",
      was.range,
      now.range,
    ],
    { cwd },
  );

  let unchanged = 0;
  const changed: Array<Pairs["changed"][number]> = [];
  const added: Array<ReviewCommit> = [];
  const dropped: Array<ReviewCommit> = [];

  for (const line of out.split("\n")) {
    const found = pairLine.exec(line);

    if (found === null) continue;

    const [, left = "-", mark = "", right = "-"] = found;
    const before = was.commits[Number(left) - 1];
    const after = now.commits[Number(right) - 1];

    if (mark === "=") unchanged += 1;
    else if (mark === "!" && before !== undefined && after !== undefined)
      changed.push({ was: before, now: after });
    else if (mark === "<" && before !== undefined) dropped.push(before);
    else if (mark === ">" && after !== undefined) added.push(after);
  }

  return { unchanged, changed, added, dropped } satisfies Pairs;
});

/**
 * A commit as text to compare: its message and patch, without what a rebase
 * always changes (the blob ids on `index` lines and the line numbers in hunk
 * headers), as `git range-diff` leaves them out.
 */
const comparable = Effect.fnUntraced(function* (
  git: Git.Git,
  cwd: string,
  sha: string,
) {
  const shown = yield* git.run(
    [
      "show",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--format=%B",
      sha,
    ],
    { cwd },
  );

  let inPatch = false;

  return shown
    .split("\n")
    .flatMap((line) => {
      if (line.startsWith("diff --git ")) inPatch = true;

      if (!inPatch) return [line];

      if (line.startsWith("index ")) return [];

      return [line.replace(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/, "@@")];
    })
    .join("\n");
});

/** A name for a commit's file in the diff: no characters a path can't hold, and not long. */
const nameOf = (commit: ReviewCommit, note: string) =>
  `${short(commit.sha)} ${commit.subject
    .replaceAll(/[\p{Cc}"\\]/gu, " ")
    .trim()
    .slice(0, 100)}${note}`;

/**
 * The difference between two commits' text as one file of a unified diff,
 * named for the commit, or between a commit and nothing for one that was
 * added or dropped.
 */
const section = Effect.fnUntraced(function* (
  git: Git.Git,
  fs: FileSystem.FileSystem,
  directory: string,
  path: string,
  was: ReviewCommit | undefined,
  now: ReviewCommit | undefined,
  cwd: string,
) {
  yield* fs.writeFileString(
    `${directory}/was`,
    was === undefined ? "" : `${yield* comparable(git, cwd, was.sha)}\n`,
  );

  yield* fs.writeFileString(
    `${directory}/now`,
    now === undefined ? "" : `${yield* comparable(git, cwd, now.sha)}\n`,
  );

  const out = yield* git.attempt(
    ["diff", "--no-index", "--no-color", "--", "was", "now"],
    { cwd: directory },
  );

  const hunks = out.stdout.split("\n");
  const first = hunks.findIndex((line) => line.startsWith("@@"));

  if (first === -1) return "";

  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    ...hunks.slice(first),
  ].join("\n");
});

/**
 * Reads a rebased worktree against the branch it started from (`worktree.base`,
 * its tip before) and the parent it was rebased onto, as the mirror has it.
 * Fails when git can't say, for the caller to carry on without it.
 */
export const inspect = Effect.fn("Rebase.inspect")(function* (
  git: Git.Git,
  fs: FileSystem.FileSystem,
  worktree: Worktree,
  parent: string,
) {
  const cwd = worktree.path;

  const to = yield* revOf(git, cwd, remoteOf(parent));
  const oldTip = worktree.base;
  const newTip = yield* revOf(git, cwd, "HEAD");
  const from = yield* mergeBase(git, cwd, oldTip, to);
  const sits = yield* mergeBase(git, cwd, newTip, to);

  const oldRange = `${from}..${oldTip}`;
  const newRange = `${sits}..${newTip}`;

  const picked = yield* list(git, cwd, `${from}..${to}`, true);

  const was = {
    range: oldRange,
    commits: yield* list(git, cwd, oldRange, false),
  };

  const now = {
    range: newRange,
    commits: yield* list(git, cwd, newRange, false),
  };

  const merges =
    (yield* mergesIn(git, cwd, oldRange)) +
    (yield* mergesIn(git, cwd, newRange));

  const status = yield* git.run(
    ["status", "--porcelain", "--untracked-files=no"],
    { cwd },
  );

  const matched = yield* pairs(git, cwd, was, now);

  const patch = yield* Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* fs.makeTempDirectoryScoped();

      const files = [
        ...(yield* Effect.forEach(matched.changed, (each) =>
          section(
            git,
            fs,
            directory,
            nameOf(each.now, ""),
            each.was,
            each.now,
            cwd,
          ),
        )),
        ...(yield* Effect.forEach(matched.added, (each) =>
          section(
            git,
            fs,
            directory,
            nameOf(each, " (added)"),
            undefined,
            each,
            cwd,
          ),
        )),
        ...(yield* Effect.forEach(matched.dropped, (each) =>
          section(
            git,
            fs,
            directory,
            nameOf(each, " (dropped)"),
            each,
            undefined,
            cwd,
          ),
        )),
      ];

      return files.filter((file) => file !== "").join("\n");
    }),
  );

  const accounted =
    matched.unchanged + matched.changed.length + matched.dropped.length ===
      was.commits.length &&
    matched.unchanged + matched.changed.length + matched.added.length ===
      now.commits.length;

  return {
    clean:
      sits === to &&
      merges === 0 &&
      status.trim() === "" &&
      accounted &&
      matched.changed.length === 0 &&
      matched.added.length === 0 &&
      matched.dropped.length === 0,
    rebase: {
      parent,
      from,
      to,
      picked,
      replayed: now.commits.length,
      unchanged: matched.unchanged,
      changed: matched.changed,
      added: matched.added,
      dropped: matched.dropped,
    },
    patch: patch === "" ? "" : `${patch}\n`,
  } satisfies Inspection;
});

const commitLines = (commits: ReadonlyArray<ReviewCommit>, most: number) => [
  ...commits
    .slice(0, most)
    .map((each) => `- ${short(each.sha)} ${each.subject}`),
  ...(commits.length > most ? [`- and ${commits.length - most} more`] : []),
];

/** What a rebase did, in a few lines, for a held summary or a Log row. */
export const describe = (rebase: ReviewRebase, most = 8) =>
  [
    `Picked up ${rebase.picked.length} ${rebase.picked.length === 1 ? "commit" : "commits"} from ${rebase.parent}:`,
    ...commitLines(rebase.picked, most),
    `${rebase.unchanged} of ${rebase.replayed} replayed commits unchanged${
      rebase.changed.length > 0 ? `, ${rebase.changed.length} changed` : ""
    }${rebase.added.length > 0 ? `, ${rebase.added.length} added` : ""}${
      rebase.dropped.length > 0 ? `, ${rebase.dropped.length} dropped` : ""
    }.`,
  ].join("\n");
