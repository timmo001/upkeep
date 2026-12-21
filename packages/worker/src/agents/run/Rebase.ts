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
  /**
   * Git can vouch for what was rebased: it sits on the parent's tip, with no
   * merge or uncommitted change, and every commit is accounted for. A rebase
   * that isn't clean but is sound is a reviewer's to judge; one that isn't
   * sound is never landed unasked.
   */
  readonly sound: boolean;
  /** Why it isn't clean, each in plain words; empty when it is. */
  readonly reasons: ReadonlyArray<string>;
  readonly rebase: ReviewRebase;
  /** The range-diffs of what changed, one file each; empty when nothing did. */
  readonly patch: string;
}

/** A commit the bot makes to rebuild a generated page: the branch can't keep it and nothing is lost. */
const regenerated = /^regenerate\b/i;

const remoteOf = (branch: string) => `refs/remotes/origin/${branch}`;

const short = (sha: string) => sha.slice(0, 8);

/** How many of the parent's commits a rebase picked up are kept by name; a branch that was long behind picked up hundreds, which are told as a count. */
const keptPicked = 30;

/** How many commits the rebase picked up from its parent. */
export const pickedOf = (rebase: ReviewRebase) =>
  rebase.pickedCount ?? rebase.picked.length;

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

/** The commits of `tip` that `upstream` already has by patch-id (`git cherry`'s `-` lines), as shas. */
const upstreamHas = Effect.fnUntraced(function* (
  git: Git.Git,
  cwd: string,
  upstream: string,
  tip: string,
) {
  const out = yield* git.attempt(["cherry", upstream, tip], { cwd });

  if (out.exitCode !== 0) return new Set<string>();

  return new Set(
    out.stdout
      .split("\n")
      .flatMap((line) => (line.startsWith("- ") ? [line.slice(2).trim()] : [])),
  );
});

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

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

  const tip = yield* revOf(git, cwd, remoteOf(parent));
  const oldTip = worktree.base;
  const newTip = yield* revOf(git, cwd, "HEAD");
  const from = yield* mergeBase(git, cwd, oldTip, tip);
  // Where the branch really sits on the parent, which is short of its tip when the rebase stopped early
  const sits = yield* mergeBase(git, cwd, newTip, tip);

  const oldRange = `${from}..${oldTip}`;
  const newRange = `${sits}..${newTip}`;

  const picked = yield* list(git, cwd, `${from}..${sits}`, true);

  const behindTip = Number(
    (yield* git.run(["rev-list", "--count", `${sits}..${tip}`], {
      cwd,
    })).trim(),
  );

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

  // A dropped commit is explained by its kind; only the ones nothing explains are shown
  const upstream = yield* upstreamHas(git, cwd, sits, oldTip);

  const droppedUpstream = matched.dropped.filter((each) =>
    upstream.has(each.sha),
  );

  const droppedRegenerate = matched.dropped.filter(
    (each) => !upstream.has(each.sha) && regenerated.test(each.subject),
  );

  const droppedOther = matched.dropped.filter(
    (each) => !upstream.has(each.sha) && !regenerated.test(each.subject),
  );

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
        ...(yield* Effect.forEach(droppedOther, (each) =>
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

  const unsound = [
    ...(sits === tip
      ? []
      : [
          `It stops ${plural(behindTip, "commit")} short of ${parent}'s current tip.`,
        ]),
    ...(merges === 0
      ? []
      : [
          `A merge commit is in the ${merges === 1 ? "range" : "ranges"} it rebased.`,
        ]),
    ...(status.trim() === ""
      ? []
      : ["Tracked files in the checkout have changes that aren't committed."]),
    ...(accounted
      ? []
      : ["git couldn't match every replayed commit with the one it replaced."]),
  ];

  const reasons = [
    ...unsound,
    ...(matched.changed.length === 0
      ? []
      : [
          `${plural(matched.changed.length, "replayed commit")} came out with a different patch, where a conflict was resolved.`,
        ]),
    ...(matched.added.length === 0
      ? []
      : [
          `${plural(matched.added.length, "commit")} ${matched.added.length === 1 ? "was" : "were"} added that the branch didn't have.`,
        ]),
    ...(matched.dropped.length === 0
      ? []
      : [
          `${plural(matched.dropped.length, "commit")} ${matched.dropped.length === 1 ? "was" : "were"} dropped.`,
        ]),
  ];

  return {
    clean: reasons.length === 0,
    sound: unsound.length === 0,
    reasons,
    rebase: {
      parent,
      from,
      to: sits,
      picked: picked.slice(-keptPicked),
      pickedCount: picked.length,
      replayed: now.commits.length,
      unchanged: matched.unchanged,
      changed: matched.changed,
      added: matched.added,
      dropped: droppedOther,
      droppedUpstream: droppedUpstream.length,
      droppedRegenerate: droppedRegenerate.length,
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

/** Which dropped commits were explained, and what the others are, in plain words. */
const droppedLines = (rebase: ReviewRebase, most: number) => {
  const upstream = rebase.droppedUpstream ?? 0;
  const regenerate = rebase.droppedRegenerate ?? 0;

  return [
    ...(upstream === 0
      ? []
      : [
          `Left out, as the parent already has them with the same patch: ${plural(upstream, "commit")}.`,
        ]),
    ...(regenerate === 0
      ? []
      : [
          `Left out, as the bot's regenerate commits the parent rebuilds: ${plural(regenerate, "commit")}.`,
        ]),
    ...(rebase.dropped.length === 0
      ? []
      : [
          "Dropped, and nothing says why:",
          ...commitLines(rebase.dropped, most),
        ]),
  ];
};

/** What a rebase did, in a few lines, for a held summary or a Log row. */
export const describe = (rebase: ReviewRebase, most = 8) =>
  [
    `Caught up with ${plural(pickedOf(rebase), "commit")} from ${rebase.parent}.`,
    `${rebase.unchanged} of ${rebase.replayed} replayed commits unchanged${
      rebase.changed.length > 0 ? `, ${rebase.changed.length} changed` : ""
    }${rebase.added.length > 0 ? `, ${rebase.added.length} added` : ""}.`,
    ...droppedLines(rebase, most),
  ].join("\n");

/** The most of the range-diff a reviewer is told in its prompt; it has the checkout for the rest. */
const maxBrief = 60_000;

/**
 * What a reviewer of a rebase is given: what the rebase did, why it isn't
 * clean, the range-diff of only the commits that changed (where a conflict was
 * resolved), the agent's own account and what the checks said.
 */
export const brief = (
  inspection: Inspection,
  agent: string,
  checks: string,
) => {
  const { rebase } = inspection;

  const patch =
    inspection.patch.length > maxBrief
      ? `${inspection.patch.slice(0, maxBrief)}\n(cut here: see git range-diff in the checkout for the rest)`
      : inspection.patch;

  return [
    `Review this rebase of the branch onto ${rebase.parent} (${short(rebase.from)} to ${short(rebase.to)}). The checkout holds the rebased branch at HEAD. Compare it with the branch as it was using git range-diff, not git diff.`,
    describe(rebase),
    `Why it needs a look:\n${inspection.reasons.map((reason) => `- ${reason}`).join("\n")}`,
    `The range-diff of only the commits whose patch changed. Where a conflict was resolved the resolution is here, so check it kept what the branch means to keep:\n${patch === "" ? "(none)" : patch}`,
    `The agent's account of the rebase and its conflicts:\n${agent}`,
    `The checks run on the rebase:\n${checks}`,
    "Look for a conflict resolved the wrong way, something the branch lost that it should keep, and anything the checks missed. Raise only points that matter.",
  ].join("\n\n");
};
