/**
 * Moving a stack's layers by hand, with plain git, in a worktree of the
 * worker's own. Each layer is a local branch (named under a per-run prefix
 * so the mirror's other worktrees never see it) rebased onto the new tip of
 * the one below, from that layer's old tip, so only its own commits move.
 * The stack goes up in one atomic `pushMany`, each branch leased on the tip
 * it was read at. It also reapplies a held fix's own commits on a tip that
 * moved since, and judges by code, not by an agent, whether a rebase kept
 * what each layer changes: the same patch with no context, or only what the
 * trunk brought in, or only code the semantic diff marks as moved, renamed or
 * reformatted.
 */
import { type RepoSlug, type RunId, Sha } from "@upkeep/api/ids";
import { Data, Effect, Schema } from "effect";
import {
  Checkouts,
  type PushMove,
  type Whose,
} from "../../checkouts/Checkouts.ts";
import { gitEnv } from "../../checkouts/Git.ts";
import type * as Git from "../../checkouts/Git.ts";
import * as SemanticDiff from "./SemanticDiff.ts";
import * as Stamp from "./Stamp.ts";

/** Where to run git, and what local branches are called here. */
export interface Ctx {
  readonly git: Git.Git;
  readonly cwd: string;
  /** Put before each branch's name in the local refs, such as `upkeep/<run>/`. */
  readonly prefix: string;
}

// Nothing may open an editor, for a rebase's commit messages or otherwise
const git = (ctx: Ctx, args: ReadonlyArray<string>) =>
  ctx.git.run(["-c", "core.editor=true", ...args], { cwd: ctx.cwd });

const trimmed = (ctx: Ctx, args: ReadonlyArray<string>) =>
  git(ctx, args).pipe(Effect.map((out) => out.trim()));

const lines = (out: string) =>
  out.split("\n").flatMap((line) => (line.trim() === "" ? [] : [line.trim()]));

const decodeSha = Schema.decodeUnknownSync(Sha);

const localOf = (ctx: Ctx, branch: string) => `${ctx.prefix}${branch}`;

/** A local branch's commit. */
export const tipOf = (ctx: Ctx, branch: string) =>
  trimmed(ctx, ["rev-parse", `refs/heads/${localOf(ctx, branch)}`]);

/** A branch's commit on origin as last fetched, or null when there's none. */
export const originOf = (ctx: Ctx, branch: string) =>
  trimmed(ctx, [
    "rev-parse",
    "--quiet",
    "--verify",
    `refs/remotes/origin/${branch}`,
  ]).pipe(Effect.orElseSucceed(() => null));

/** Whether `ancestor` is in `of`'s history. */
export const contains = (ctx: Ctx, of: string, ancestor: string) =>
  git(ctx, ["merge-base", "--is-ancestor", ancestor, of]).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

/** Whether a rebase or cherry-pick is paused in the worktree. */
export const paused = (ctx: Ctx) =>
  Effect.forEach(["REBASE_HEAD", "CHERRY_PICK_HEAD"], (ref) =>
    git(ctx, ["rev-parse", "--quiet", "--verify", ref]).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ),
  ).pipe(Effect.map((each) => each.some(Boolean)));

/** Undo whatever rebase or cherry-pick is paused in the worktree. */
export const abort = (ctx: Ctx) =>
  Effect.all([
    git(ctx, ["rebase", "--abort"]).pipe(Effect.ignore),
    git(ctx, ["cherry-pick", "--abort"]).pipe(Effect.ignore),
  ]).pipe(Effect.asVoid);

/** Leave the worktree detached at its tip, holding no branch. */
export const detach = (ctx: Ctx) =>
  git(ctx, ["checkout", "--quiet", "--detach"]).pipe(Effect.ignore);

/** Leave the worktree detached at a commit, holding no branch. */
export const checkout = (ctx: Ctx, ref: string) =>
  git(ctx, ["checkout", "--quiet", "--detach", ref]);

/** Leave the worktree detached at a layer's local tip, so no branch is checked out to block moving it. */
export const detachAt = (ctx: Ctx, branch: string) =>
  checkout(ctx, `refs/heads/${localOf(ctx, branch)}`);

/** Move a layer's local branch to a commit, for a fix made on it. */
export const advance = (ctx: Ctx, branch: string, commit: string) =>
  git(ctx, ["branch", "--force", localOf(ctx, branch), commit]);

/** Make each branch's local copy, at the commit origin has it, ready to restack. */
export const branchOff = Effect.fnUntraced(function* (
  ctx: Ctx,
  branches: ReadonlyArray<string>,
) {
  yield* detach(ctx);

  for (const branch of branches)
    yield* git(ctx, [
      "branch",
      "--force",
      localOf(ctx, branch),
      `refs/remotes/origin/${branch}`,
    ]);
});

/** Remove the local copies, leaving the worktree detached. */
export const dropLocal = Effect.fnUntraced(function* (
  ctx: Ctx,
  branches: ReadonlyArray<string>,
) {
  yield* abort(ctx);
  yield* detach(ctx);

  for (const branch of branches)
    yield* git(ctx, [
      "branch",
      "--delete",
      "--force",
      localOf(ctx, branch),
    ]).pipe(Effect.ignore);
});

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
 * finish the job by hand; running this again after carries on.
 */
export const restack = Effect.fnUntraced(function* (
  ctx: Ctx,
  branches: ReadonlyArray<string>,
  trunk: string | null,
  old: ReadonlyMap<string, string>,
) {
  let moved = false;

  for (const [index, branch] of branches.entries()) {
    const below = index === 0 ? null : (branches[index - 1] ?? null);
    const onto = below === null ? trunk : yield* tipOf(ctx, below);

    if (onto === null) continue;

    const tip = yield* tipOf(ctx, branch);

    if (yield* contains(ctx, tip, onto)) continue;

    const previous = below === null ? undefined : old.get(below);

    const upstream =
      previous !== undefined && (yield* contains(ctx, tip, previous))
        ? previous
        : yield* trimmed(ctx, ["merge-base", tip, onto]);

    const rebased = yield* git(ctx, [
      "rebase",
      "--quiet",
      "--onto",
      onto,
      upstream,
      localOf(ctx, branch),
    ]).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        paused(ctx).pipe(
          Effect.flatMap((stopped) =>
            stopped ? Effect.succeed(false) : Effect.fail(error),
          ),
        ),
      ),
    );

    if (!rebased) {
      const rest = branches.slice(index + 1).map((above, offset) => {
        const under = localOf(ctx, branches[index + offset] ?? branch);
        const from = old.get(branches[index + offset] ?? branch);
        const aboveLocal = localOf(ctx, above);

        return from === undefined
          ? `git rebase --onto ${under} $(git merge-base ${aboveLocal} ${under}) ${aboveLocal}`
          : `git rebase --onto ${under} ${from} ${aboveLocal}`;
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
  ctx: Ctx,
  branches: ReadonlyArray<string>,
) {
  const tips = new Map<string, string>();

  for (const branch of branches) {
    const tip = yield* originOf(ctx, branch);

    if (tip !== null) tips.set(branch, tip);
  }

  return tips;
});

/** Each branch's local commit, for {@link restack}'s `old`. */
export const localTips = Effect.fnUntraced(function* (
  ctx: Ctx,
  branches: ReadonlyArray<string>,
) {
  const tips = new Map<string, string>();

  for (const branch of branches) tips.set(branch, yield* tipOf(ctx, branch));

  return tips;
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

/** A worktree a held fix can't be checked out in, which is as true on every later pass. */
export class CheckoutRefused extends Schema.TaggedError<CheckoutRefused>()(
  "CheckoutRefused",
  { why: Schema.String },
) {
  override get message() {
    return this.why;
  }
}

const move = (ctx: Ctx, ref: string) =>
  checkout(ctx, ref).pipe(
    Effect.catch((error) =>
      git(ctx, ["ls-files", "--unmerged"]).pipe(
        Effect.orElseSucceed(() => ""),
        Effect.flatMap((unmerged) =>
          Effect.fail(
            new CheckoutRefused({
              why:
                unmerged === ""
                  ? `git couldn't check the fix out in its worktree: ${error.message.split("\n").at(0) ?? ""}`
                  : "its worktree was left with merge conflicts unresolved",
            }),
          ),
        ),
      ),
    ),
  );

/**
 * Reapply a held fix's own commits on top of `onto`, leaving the worktree
 * detached at the result. When the fix already has `onto` in its history, as
 * it does when the branch hasn't moved, it is taken as it is, merge commits
 * included. Otherwise those in `commit` and not in `from`, nor in any of
 * `exclude`, such as the base branch, are cherry-picked, none that `onto`
 * already has by patch, so a rebased layer's own commits and a fix already
 * applied below aren't applied twice. A merge commit can't be carried over
 * that way, so a fix with one fails, as does a conflict, which is undone.
 */
export const reapply = Effect.fnUntraced(function* (
  ctx: Ctx,
  onto: string,
  commit: string,
  from: string | null,
  exclude: ReadonlyArray<string>,
) {
  if (yield* contains(ctx, commit, onto)) {
    yield* move(ctx, commit);

    return commit;
  }

  const fork =
    from === null
      ? null
      : yield* trimmed(ctx, ["merge-base", from, commit]).pipe(
          Effect.orElseSucceed(() => null),
        );

  const known = yield* Effect.filter(exclude, (ref) =>
    git(ctx, ["rev-parse", "--quiet", "--verify", ref]).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ),
  );

  const outside = [
    ...(fork === null ? [] : [`^${fork}`]),
    ...known.map((ref) => `^${ref}`),
  ];

  const merges = lines(
    yield* git(ctx, ["rev-list", "--merges", commit, ...outside]),
  );

  if (merges.length > 0)
    return yield* new ReapplyFailed({
      why: "the fix has a merge commit, and the branch has moved since",
    });

  const own = lines(
    yield* git(ctx, [
      "rev-list",
      "--reverse",
      "--no-merges",
      "--cherry-pick",
      "--right-only",
      `${onto}...${commit}`,
      ...outside,
    ]),
  );

  yield* move(ctx, onto);

  if (own.length === 0) return onto;

  return yield* git(ctx, [
    "cherry-pick",
    "--allow-empty",
    "--keep-redundant-commits",
    ...own,
  ]).pipe(
    Effect.andThen(trimmed(ctx, ["rev-parse", "HEAD"])),
    Effect.catch((error) =>
      git(ctx, ["cherry-pick", "--abort"]).pipe(
        Effect.ignore,
        Effect.andThen(
          Effect.fail(
            new ReapplyFailed({ why: error.message.split("\n").at(0) ?? "" }),
          ),
        ),
      ),
    ),
  );
});

/** What a layer changes: its tip against the commit below it. */
export interface Span {
  readonly base: string;
  readonly tip: string;
}

// A diff's patch identity with no context lines, so the same edit on a base
// that moved underneath it still matches
const patchId = (ctx: Ctx, from: string, to: string, path: string | null) =>
  ctx.git
    .exec(
      "sh",
      [
        "-c",
        'git diff --no-color --no-ext-diff --no-textconv --ignore-submodules=dirty -U0 "$1" "$2" -- ${3:+"$3"} | git patch-id --stable',
        "patch-id",
        from,
        to,
        path ?? "",
      ],
      { cwd: ctx.cwd, env: gitEnv() },
    )
    .pipe(Effect.map((out) => out.stdout.trim().split(" ")[0] ?? ""));

const textAt = (ctx: Ctx, commit: string, path: string) =>
  git(ctx, ["show", `${commit}:${path}`]).pipe(Effect.orElseSucceed(() => ""));

/**
 * The files whose behaviour a rebase changed in a layer, from what it
 * changed `before` to what it changes `after`, or none when it kept all of
 * it. A file counts as kept when its own edit is the same patch with no
 * context, when what changed in it is only what the base brought in, or when
 * the base didn't touch it and the semantic diff finds nothing in it that
 * changes what the code does.
 */
export const judge = Effect.fnUntraced(function* (
  ctx: Ctx,
  before: Span,
  after: Span,
) {
  if (
    (yield* patchId(ctx, before.base, before.tip, null)) ===
    (yield* patchId(ctx, after.base, after.tip, null))
  )
    return [];

  const files = [
    ...new Set([
      ...lines(
        yield* git(ctx, ["diff", "--name-only", before.base, before.tip]),
      ),
      ...lines(yield* git(ctx, ["diff", "--name-only", after.base, after.tip])),
    ]),
  ];

  const changed: Array<string> = [];

  for (const file of files) {
    if (
      (yield* patchId(ctx, before.base, before.tip, file)) ===
      (yield* patchId(ctx, after.base, after.tip, file))
    )
      continue;

    const tipMoved = yield* patchId(ctx, before.tip, after.tip, file);
    const baseMoved = yield* patchId(ctx, before.base, after.base, file);

    if (tipMoved === baseMoved) continue;

    if (baseMoved === "" && SemanticDiff.reads(file)) {
      const semantic = yield* SemanticDiff.semanticOf(
        file,
        yield* textAt(ctx, before.tip, file),
        yield* textAt(ctx, after.tip, file),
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
  ctx: Ctx,
  branches: ReadonlyArray<string>,
  trunk: string,
) {
  const changed: Array<{
    readonly branch: string;
    readonly files: ReadonlyArray<string>;
  }> = [];

  for (const [index, branch] of branches.entries()) {
    const below = index === 0 ? null : (branches[index - 1] ?? null);
    const was = yield* originOf(ctx, branch);
    const now = yield* tipOf(ctx, branch);

    if (was === null || was === now) continue;

    // What the layer was stacked on: where it forks from the layer below on origin, so a commit someone added to that layer meanwhile isn't counted as the layer's own change
    const wasBelow =
      below === null
        ? yield* trimmed(ctx, ["merge-base", trunk, was])
        : yield* Effect.gen(function* () {
            const under = yield* originOf(ctx, below);

            return under === null
              ? yield* trimmed(ctx, ["merge-base", trunk, was])
              : yield* trimmed(ctx, ["merge-base", was, under]);
          });

    const nowBelow =
      below === null
        ? yield* trimmed(ctx, ["merge-base", trunk, now])
        : yield* tipOf(ctx, below);

    const files = yield* judge(
      ctx,
      { base: wasBelow, tip: was },
      { base: nowBelow, tip: now },
    );

    if (files.length > 0) changed.push({ branch, files });
  }

  return changed;
});

/**
 * Push every layer that moved in one atomic push, each leased on the tip
 * origin had when the stack was read (`read`), not as the mirror has it now:
 * making a worktree fetches, and a layer someone pushed to meanwhile would
 * otherwise be leased on its new tip and overwritten. The push goes through
 * Checkouts so the commits carry the run's trailer and it is the one place
 * that decides what goes up. A worktree per layer starts where origin has it
 * and is moved to the layer's local tip; a layer someone pushed to meanwhile
 * fails the whole push with `PushRejected` and nothing goes up.
 */
export const pushLayers = Effect.fnUntraced(function* (
  ctx: Ctx,
  input: {
    readonly repo: RepoSlug;
    readonly run: RunId;
    readonly branches: ReadonlyArray<string>;
    readonly read: ReadonlyMap<string, string>;
    readonly whose: Whose;
  },
) {
  const checkouts = yield* Checkouts;
  const moves: Array<PushMove> = [];

  for (const branch of input.branches) {
    const local = yield* tipOf(ctx, branch);
    const origin = input.read.get(branch);

    if (origin === undefined || local === origin) continue;

    const worktree = yield* checkouts.worktree({
      repo: input.repo,
      ref: branch,
      name: `shepherd-push-${branch.replaceAll("/", "-")}`,
      run: input.run,
    });

    yield* ctx.git.run(["reset", "--hard", "--quiet", local], {
      cwd: worktree.path,
    });

    moves.push({ worktree, branch, expected: decodeSha(origin) });
  }

  // The recreated commits still carry the run that first pushed them, which the push refuses
  yield* Stamp.unstampStack(
    ctx.git,
    moves.map((move) => move.worktree),
    input.run,
    checkouts.authorEnv,
  );

  return yield* checkouts.pushMany(input.run, moves, input.whose);
});
