/**
 * Moving a stack's layers by hand, with plain git, for when `gh stack` can't:
 * it fails, doesn't know the stack, or knows only part of it. Each layer is
 * rebased onto the new tip of the one below, from that layer's old tip, so
 * only its own commits move, and the whole stack goes up in one atomic push,
 * each branch leased on the tip it was read at. It also reapplies a held
 * fix's own commits on a tip that moved since, and judges by code, not by an
 * agent, whether a rebase kept what each layer changes: the same patch with
 * no context, or only what the trunk brought in, or only code the semantic
 * diff marks as moved, renamed or reformatted.
 */
import { Data, Effect, Schema } from "effect";
import { run } from "../Command";
import * as SemanticDiff from "../SemanticDiff";

type Options = { readonly cwd: string; readonly trusted: string };

// Nothing may open an editor, for a rebase's commit messages or otherwise
const git = (args: ReadonlyArray<string>, options: Options) =>
  run("git", ["-c", "core.editor=true", ...args], options);

const trimmed = (args: ReadonlyArray<string>, options: Options) =>
  git(args, options).pipe(Effect.map((out) => out.trim()));

const lines = (out: string) =>
  out.split("\n").flatMap((line) => (line.trim() === "" ? [] : [line.trim()]));

/** A local branch's commit. */
export const tipOf = (branch: string, options: Options) =>
  trimmed(["rev-parse", `refs/heads/${branch}`], options);

/** A branch's commit on origin as last fetched, or null when there's none. */
export const originOf = (branch: string, options: Options) =>
  trimmed(
    ["rev-parse", "--quiet", "--verify", `refs/remotes/origin/${branch}`],
    options,
  ).pipe(Effect.orElseSucceed(() => null));

/** Whether `ancestor` is in `of`'s history. */
export const contains = (of: string, ancestor: string, options: Options) =>
  git(["merge-base", "--is-ancestor", ancestor, of], options).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

/** Whether a rebase or cherry-pick is paused in the worktree. */
export const paused = (options: Options) =>
  Effect.forEach(["REBASE_HEAD", "CHERRY_PICK_HEAD"], (ref) =>
    git(["rev-parse", "--quiet", "--verify", ref], options).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ),
  ).pipe(Effect.map((each) => each.some(Boolean)));

/** Undo whatever rebase or cherry-pick is paused in the worktree. */
export const abort = (options: Options) =>
  Effect.all([
    git(["rebase", "--abort"], options).pipe(Effect.ignore),
    git(["cherry-pick", "--abort"], options).pipe(Effect.ignore),
  ]).pipe(Effect.asVoid);

/** Leave the worktree detached at its tip, holding no branch. */
export const detach = (options: Options) =>
  git(["checkout", "--quiet", "--detach"], options).pipe(Effect.ignore);

/** Where restacking got to: every layer in step, or paused on a conflict. */
export type Restacked = Data.TaggedEnum<{
  Done: { readonly moved: boolean };
  Paused: {
    readonly branch: string;
    /** What's left after the paused rebase, as commands, in order. */
    readonly steps: ReadonlyArray<string>;
  };
}>;

export const Restacked = Data.taggedEnum<Restacked>();

/**
 * Bring every layer into step, bottom first: the bottom onto `trunk` when
 * it's given, such as `origin/dev`, and each other onto the layer below's tip.
 * A layer already holding what's below it is left alone. Each moves from the
 * layer below's old tip in `old`, by branch, or where it forked from it, so
 * only the layer's own commits are replayed; merge commits are dropped, as
 * GitHub merges a stack only with a linear history, and commits already below
 * are skipped. A conflict is left paused on its layer, with the commands that
 * finish the job by hand, for an agent; running this again after carries on.
 */
export const restack = Effect.fnUntraced(function* (
  branches: ReadonlyArray<string>,
  trunk: string | null,
  old: ReadonlyMap<string, string>,
  options: Options,
) {
  let moved = false;

  for (const [index, branch] of branches.entries()) {
    const below = index === 0 ? null : (branches[index - 1] ?? null);
    const onto = below === null ? trunk : yield* tipOf(below, options);

    if (onto === null) continue;

    const tip = yield* tipOf(branch, options);

    if (yield* contains(tip, onto, options)) continue;

    const previous = below === null ? undefined : old.get(below);

    const upstream =
      previous !== undefined && (yield* contains(tip, previous, options))
        ? previous
        : yield* trimmed(["merge-base", tip, onto], options);

    const rebased = yield* git(
      ["rebase", "--quiet", "--onto", onto, upstream, branch],
      options,
    ).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        paused(options).pipe(
          Effect.flatMap((stopped) =>
            stopped ? Effect.succeed(false) : Effect.fail(error),
          ),
        ),
      ),
    );

    if (!rebased) {
      const rest = branches.slice(index + 1).map((above, offset) => {
        const under = branches[index + offset] ?? branch;
        const from = old.get(under);

        return from === undefined
          ? `git rebase --onto ${under} $(git merge-base ${above} ${under}) ${above}`
          : `git rebase --onto ${under} ${from} ${above}`;
      });

      return Restacked.Paused({
        branch,
        steps: ["git rebase --continue", ...rest],
      });
    }

    moved = true;
  }

  return Restacked.Done({ moved });
});

/** Each branch's commit on origin as last fetched, for {@link restack}'s `old`. */
export const originTips = Effect.fnUntraced(function* (
  branches: ReadonlyArray<string>,
  options: Options,
) {
  const tips = new Map<string, string>();

  for (const branch of branches) {
    const tip = yield* originOf(branch, options);

    if (tip !== null) tips.set(branch, tip);
  }

  return tips;
});

/** Each branch's local commit, for {@link restack}'s `old`. */
export const localTips = Effect.fnUntraced(function* (
  branches: ReadonlyArray<string>,
  options: Options,
) {
  const tips = new Map<string, string>();

  for (const branch of branches)
    tips.set(branch, yield* tipOf(branch, options));

  return tips;
});

/** One branch to push: its new commit, and the tip on GitHub it replaces. */
export interface Move {
  readonly branch: string;
  readonly from: string | null;
  readonly to: string;
}

/**
 * Push every move in one atomic push to `remote`, each leased on the tip it
 * replaces, so a branch someone pushed to meanwhile fails the whole push
 * rather than losing their work. Returns whether it went up.
 */
export const pushMoves = (
  moves: ReadonlyArray<Move>,
  options: Options,
  remote = "origin",
) =>
  moves.length === 0
    ? Effect.succeed(true)
    : git(
        [
          "push",
          "--quiet",
          "--atomic",
          ...moves.map(
            ({ branch, from }) =>
              `--force-with-lease=refs/heads/${branch}${from === null ? "" : `:${from}`}`,
          ),
          remote,
          ...moves.map(({ branch, to }) => `${to}:refs/heads/${branch}`),
        ],
        options,
      ).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );

/**
 * Every branch whose local commit, or the one in `tips` for it, isn't
 * origin's, as moves leased on origin's, so the stack goes up as one with
 * {@link pushMoves}.
 */
export const movesOf = Effect.fnUntraced(function* (
  branches: ReadonlyArray<string>,
  options: Options,
  tips?: ReadonlyMap<string, string>,
) {
  const moves: Array<Move> = [];

  for (const branch of branches) {
    const to = tips?.get(branch) ?? (yield* tipOf(branch, options));
    const from = yield* originOf(branch, options);

    if (to !== from) moves.push({ branch, from, to });
  }

  return moves;
});

/**
 * Push a stack's layers that moved, their local commits or those in `tips`,
 * in one atomic push leased on what GitHub had, never through `gh stack
 * push`, which forces without a lease. Returns whether anything went up, and
 * fails with {@link PushRefused} when a layer moved on GitHub meanwhile.
 */
export const pushStack = Effect.fnUntraced(function* (
  branches: ReadonlyArray<string>,
  options: Options,
  tips?: ReadonlyMap<string, string>,
) {
  const moves = yield* movesOf(branches, options, tips);

  if (!(yield* pushMoves(moves, options)))
    return yield* new PushRefused({
      branches: moves.map((move) => move.branch),
    });

  return moves.length > 0;
});

/** Why a held fix couldn't be reapplied on its branch's new tip. */
export class ReapplyFailed extends Schema.TaggedError<ReapplyFailed>()(
  "ReapplyFailed",
  { why: Schema.String },
) {
  override get message() {
    return this.why;
  }
}

/**
 * A stack's push GitHub refused, as a layer moved there since it was read.
 * Nothing went up, and the next fix starts from what's there.
 */
export class PushRefused extends Schema.TaggedError<PushRefused>()(
  "PushRefused",
  { branches: Schema.Array(Schema.String) },
) {
  override get message() {
    return `GitHub refused the push, as one of ${this.branches.join(", ")} moved there since; nothing went up`;
  }
}

/**
 * Reapply a held fix's own commits on top of `onto`, leaving the worktree
 * detached at the result: those in `commit` and not in `from`, nor in any of
 * `exclude`, such as the base branch, and none `onto` already has by patch,
 * so a rebased layer's own commits and a fix already applied below aren't
 * applied twice. A conflict is undone, and fails with why.
 */
export const reapply = Effect.fnUntraced(function* (
  onto: string,
  commit: string,
  from: string | null,
  exclude: ReadonlyArray<string>,
  options: Options,
) {
  const fork =
    from === null
      ? null
      : yield* trimmed(["merge-base", from, commit], options).pipe(
          Effect.orElseSucceed(() => null),
        );

  const known = yield* Effect.filter(exclude, (ref) =>
    git(["rev-parse", "--quiet", "--verify", ref], options).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ),
  );

  const own = lines(
    yield* git(
      [
        "rev-list",
        "--reverse",
        "--no-merges",
        "--cherry-pick",
        "--right-only",
        `${onto}...${commit}`,
        ...(fork === null ? [] : [`^${fork}`]),
        ...known.map((ref) => `^${ref}`),
      ],
      options,
    ),
  );

  yield* git(["checkout", "--quiet", "--detach", onto], options);

  if (own.length === 0) return onto;

  return yield* git(
    ["cherry-pick", "--allow-empty", "--keep-redundant-commits", ...own],
    options,
  ).pipe(
    Effect.andThen(trimmed(["rev-parse", "HEAD"], options)),
    Effect.catch((error) =>
      git(["cherry-pick", "--abort"], options).pipe(
        Effect.ignore,
        Effect.andThen(
          Effect.fail(
            new ReapplyFailed({
              why:
                (error instanceof Error ? error.message : String(error))
                  .split("\n")
                  .at(0) ?? "",
            }),
          ),
        ),
      ),
    ),
  );
});

/**
 * Put a held fix on `branch`: a fast-forward when it's still on the
 * branch's tip, or its own commits reapplied with {@link reapply} when the
 * branch moved since. Says which, with the tip it went onto and what it
 * made, and fails with {@link ReapplyFailed} when it no longer applies,
 * leaving the branch as it was.
 */
export const carry = Effect.fnUntraced(function* (
  branch: string,
  commit: string,
  exclude: ReadonlyArray<string>,
  options: Options,
) {
  const tip = yield* tipOf(branch, options);

  if (yield* contains(commit, tip, options)) {
    yield* git(["update-ref", `refs/heads/${branch}`, commit, tip], options);

    return { how: "forward", onto: tip, made: commit } as const;
  }

  const made = yield* reapply(tip, commit, null, exclude, options);

  yield* git(["update-ref", `refs/heads/${branch}`, made, tip], options);

  return { how: "reapplied", onto: tip, made } as const;
});

/** What a layer changes: its tip against the commit below it. */
export interface Span {
  readonly base: string;
  readonly tip: string;
}

// A diff's patch identity with no context lines, so the same edit on a base
// that moved underneath it still matches
const patchId = (
  from: string,
  to: string,
  path: string | null,
  options: Options,
) =>
  run(
    "sh",
    [
      "-c",
      'git diff --no-color --no-ext-diff -U0 "$1" "$2" -- ${3:+"$3"} | git patch-id --stable',
      "patch-id",
      from,
      to,
      path ?? "",
    ],
    options,
  ).pipe(Effect.map((out) => out.trim().split(" ")[0] ?? ""));

const textAt = (commit: string, path: string, options: Options) =>
  git(["show", `${commit}:${path}`], options).pipe(
    Effect.orElseSucceed(() => ""),
  );

/**
 * The files whose behaviour a rebase changed in a layer, from what it
 * changed `before` to what it changes `after`, or none when it kept all of
 * it. A file counts as kept when its own edit is the same patch with no
 * context, when what changed in it is only what the base brought in, or when
 * the base didn't touch it and the semantic diff finds nothing in it that
 * changes what the code does.
 */
export const judge = Effect.fnUntraced(function* (
  before: Span,
  after: Span,
  options: Options,
) {
  if (
    (yield* patchId(before.base, before.tip, null, options)) ===
    (yield* patchId(after.base, after.tip, null, options))
  )
    return [];

  const files = [
    ...new Set([
      ...lines(
        yield* git(["diff", "--name-only", before.base, before.tip], options),
      ),
      ...lines(
        yield* git(["diff", "--name-only", after.base, after.tip], options),
      ),
    ]),
  ];

  const changed: Array<string> = [];

  for (const file of files) {
    if (
      (yield* patchId(before.base, before.tip, file, options)) ===
      (yield* patchId(after.base, after.tip, file, options))
    )
      continue;

    const tipMoved = yield* patchId(before.tip, after.tip, file, options);
    const baseMoved = yield* patchId(before.base, after.base, file, options);

    if (tipMoved === baseMoved) continue;

    if (baseMoved === "" && SemanticDiff.reads(file)) {
      const semantic = yield* SemanticDiff.semanticOf(
        file,
        yield* textAt(before.tip, file, options),
        yield* textAt(after.tip, file, options),
      );

      if (semantic !== undefined && semantic.read === 0) continue;
    }

    changed.push(file);
  }

  return changed;
});

/**
 * {@link judge} for each layer of a stack, from origin's tips as last fetched
 * to the local branches, the bottom against where it forks from `trunk`, such
 * as `origin/dev`, before and after. Returns each layer whose behaviour
 * changed, with its files.
 */
export const judgeStack = Effect.fnUntraced(function* (
  branches: ReadonlyArray<string>,
  trunk: string,
  options: Options,
) {
  const changed: Array<{
    readonly branch: string;
    readonly files: ReadonlyArray<string>;
  }> = [];

  for (const [index, branch] of branches.entries()) {
    const below = index === 0 ? null : (branches[index - 1] ?? null);
    const was = yield* originOf(branch, options);
    const now = yield* tipOf(branch, options);

    if (was === null || was === now) continue;

    const wasBelow =
      below === null
        ? yield* trimmed(["merge-base", trunk, was], options)
        : ((yield* originOf(below, options)) ??
          (yield* trimmed(["merge-base", trunk, was], options)));

    const nowBelow =
      below === null
        ? yield* trimmed(["merge-base", trunk, now], options)
        : yield* tipOf(below, options);

    const files = yield* judge(
      { base: wasBelow, tip: was },
      { base: nowBelow, tip: now },
      options,
    );

    if (files.length > 0) changed.push({ branch, files });
  }

  return changed;
});
