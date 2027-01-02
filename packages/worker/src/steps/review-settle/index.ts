/**
 * The `review-settle` step: what a review item's answer does, once Runs has
 * queued it for the answer. The item carries the change (`held.detail`), and
 * the choice says what to do with it:
 *
 * - `approve` applies the stored patch with `git am --3way` onto a fresh
 *   checkout of the branch it was made for, once every file in it can be named
 *   the way the sheet names them (the kept worktree's own commits
 *   when the stored patch was cut to the cap, which are first checked to be
 *   the ones he was shown), validates it, and pushes under the repository's
 *   lock. A patch that no longer applies is met by rebasing the kept
 *   worktree's commits over the branch, when it's on this machine. Main having
 *   moved is met by applying again on its new tip, up to four more times,
 *   waiting twice as long each time. Anything else that goes wrong holds the
 *   review again, with the error for the sheet to show in its change, so it
 *   never just vanishes.
 * - `approve` of a change a patch can't carry, a rebase (the kept worktree's
 *   tip no longer holds the commit the change was made on) or one holding a
 *   merge, applies nothing: once the worktree's commits are checked to be the
 *   ones he was shown, its tip is pushed as it is, leased on the tip the change
 *   started from, so a branch that moved since is never overwritten. Only a
 *   rebase is forced. One whose worktree is gone or has moved, or whose branch
 *   moved, is held again recommending Start fresh.
 * - `revise-resume` sends the builder's own session in its kept worktree the
 *   note with why the change came back, once per answer; `revise-fresh` starts
 *   a new builder, on any machine, on a fresh checkout with the note and, when
 *   a patch can carry it, the earlier change applied. Either holds the new
 *   change as a review, unless the resumed builder commits nothing, which ends
 *   the settle there.
 * - `drop` releases the kept worktree and ends the builder.
 *
 * The step is queued only for items that nobody else settles: Shepherd's held
 * fixes name themselves in `detail.handler` and stay with Shepherd's loop.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import type { Held as HeldItem, ReviewDetail } from "@upkeep/api/held/Schema";
import { ReviewCommit, SemanticFile } from "@upkeep/api/held/Schema";
import { filesOf } from "@upkeep/api/held/patch";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { madeByTrailer } from "@upkeep/api/github/Schema";
import { HeldId } from "@upkeep/api/ids";
import {
  defineStep,
  type Finding,
  Output,
  StepFailed,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Effect, FileSystem, Option, Path, Result, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import {
  AgentRun,
  type AgentRequest,
  reviewChoices,
  sessionVanished,
} from "../../agents/run/AgentRun.ts";
import { tellLanded } from "../../agents/run/Landed.ts";
import {
  diffOf,
  patchOf,
  mergedSince,
  rewrittenSince,
  storedPatch,
} from "../../agents/run/Patch.ts";
import { semanticOf } from "../../agents/run/Semantic.ts";
import { settlePull } from "./pull.ts";
import type { Service as GitHubData } from "@upkeep/api/github/Service";
import type { Service as Sessions } from "@upkeep/api/sessions/Service";
import type { GitHubAccess } from "../../runtime/GitHub.ts";
import { Checkouts, type Worktree } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { miseTasks } from "../deps/shared.ts";
import {
  validation,
  withoutRunTrailers,
  withoutRunTrailersOf,
} from "./validation.ts";
import { type Whose, whoseAnswered } from "../../checkouts/Checkouts.ts";
import { applyPatch, whileMoved } from "../../checkouts/landing.ts";

const failure = (message: string, transient = false) =>
  new StepFailed({ step: "review-settle", message, transient });

/** Why a change couldn't land, as the held error says it. */
class Cannot extends Schema.TaggedError<Cannot>()("Cannot", {
  message: Schema.String,
}) {}

/** The branch moved under the push, which another go on its new tip may get past. */
class Moved extends Schema.TaggedError<Moved>()("Moved", {
  message: Schema.String,
}) {}

/**
 * The kept worktree no longer holds the commits he was shown. What it holds
 * now comes with the error, so the review can be held again with that.
 */
class Changed extends Schema.TaggedError<Changed>()("Changed", {
  message: Schema.String,
  commits: Schema.Array(ReviewCommit),
  patch: Schema.String,
  partial: Schema.optionalKey(Schema.Boolean),
  diff: Schema.optionalKey(Schema.String),
  semantic: Schema.optionalKey(Schema.Array(SemanticFile)),
}) {}

/**
 * A rebase or a merge that can't land from what's here: its kept worktree is
 * gone or has moved, or the branch moved under the lease. It can't be rebuilt
 * from a patch, so the review is held again recommending Start fresh.
 */
class Unpushed extends Schema.TaggedError<Unpushed>()("Unpushed", {
  message: Schema.String,
}) {}

/** The patch doesn't apply to the branch any more, and there's no kept worktree here to rebase its commits from. */
class Unapplied extends Schema.TaggedError<Unapplied>()("Unapplied", {
  message: Schema.String,
}) {}

/** What Runs puts in the firing's payload. */
const Fired = Schema.Struct({ held: HeldId });

const decodeFired = Schema.decodeUnknownOption(Fired);

interface Answered {
  readonly item: HeldItem;
  readonly detail: ReviewDetail;
  readonly choice: string;
}

const heldIdOf = (
  input: StepInput<"review-settle">,
  payload: StepContext["bindings"]["payload"],
) => input.held ?? Option.getOrUndefined(decodeFired(payload))?.held;

/** The answered item and its change, or nothing when this isn't ours to settle. */
const read = Effect.fnUntraced(function* (
  input: StepInput<"review-settle">,
  context: StepContext,
) {
  const id = heldIdOf(input, context.bindings.payload);

  if (id === undefined)
    return yield* failure("The run names no review item to settle");

  const held = yield* Held;

  const item = yield* held
    .get({ held: id })
    .pipe(Effect.mapError(() => failure(`The item ${id} isn't there`)));

  const choice = item.answer?.choice;

  if (
    item.kind !== "review" ||
    item.state !== "answered" ||
    choice === undefined
  )
    return Option.none<Answered>();

  const detail = yield* held
    .detail({ held: id })
    .pipe(Effect.mapError(() => failure(`The item ${id} isn't there`)));

  return detail === null || detail.handler === "shepherd"
    ? Option.none<Answered>()
    : Option.some({ item, detail, choice } satisfies Answered);
});

export const check = Effect.fnUntraced(function* (
  input: StepInput<"review-settle">,
  context: StepContext,
) {
  const found = yield* read(input, context);

  return Option.match(found, {
    onNone: (): ReadonlyArray<Finding> => [],
    onSome: ({ item, detail, choice }): ReadonlyArray<Finding> => [
      {
        key: `review-settle:${item.id}`,
        kind: choice,
        summary: `${choice}: ${item.title}`,
        repo: detail.repo,
      },
    ],
  });
});

const outcome = (
  kind: StepOutcome["outcome"],
  summary: string,
  outputs: StepOutcome["outputs"] = [],
  agent = false,
): StepOutcome => ({ outcome: kind, summary, findings: [], outputs, agent });

/** The builder's kept worktree on this machine, when it's still there. */
const keptWorktree = Effect.fnUntraced(function* (detail: ReviewDetail) {
  const checkouts = yield* Checkouts;

  return detail.worktree === undefined
    ? Option.none()
    : yield* checkouts.open(detail.worktree).pipe(Effect.option);
});

/** Lets go of what the builder kept here: its worktree. Its session is ended by the server when the review is answered. */
const releaseBuilder = Effect.fnUntraced(function* (detail: ReviewDetail) {
  const checkouts = yield* Checkouts;

  const kept = yield* keptWorktree(detail);

  if (Option.isSome(kept)) yield* checkouts.release(kept.value);

  return Option.isSome(kept);
});

/** What a re-held review recommends: sending it back, never Approve, which just failed. Resuming is skipped when OpenCode no longer has the session. */
const recommendAfterFailure = (
  detail: ReviewDetail,
  choices: ReadonlyArray<{ readonly id: string }>,
) =>
  [
    ...(detail.session !== undefined &&
    detail.worktree !== undefined &&
    detail.error?.includes(sessionVanished) !== true
      ? ["revise-resume"]
      : []),
    "revise-fresh",
  ].find((id) => choices.some((choice) => choice.id === id));

/**
 * The change without its diff, semantic diffs, rebase view or the mark that
 * its patch was cut, for a change whose patch is being replaced. That a patch
 * could carry it is forgotten too, as the new one's may not.
 */
const omitDiff = (detail: ReviewDetail): ReviewDetail => {
  const {
    diff: _diff,
    semantic: _semantic,
    partial: _partial,
    rebase: _rebase,
    rebased,
    ...rest
  } = detail;

  return { ...rest, ...(rebased === true && { rebased }) };
};

/**
 * Holds the review again, with why it didn't go through in its change for the
 * sheet to say, for him to answer once more. `changed` is what the change is
 * now, when it isn't what he saw. A rebase or a merge (`fresh`) recommends
 * Start fresh, as resuming its builder can't make the branch land.
 */
const rehold = Effect.fnUntraced(function* (
  answered: Answered,
  context: StepContext,
  why: string,
  changed: Partial<ReviewDetail> = {},
  fresh = false,
) {
  const held = yield* Held;
  const log = yield* RunLog;
  const { item, detail } = answered;

  const choices = item.choices.length > 0 ? item.choices : reviewChoices;

  // The diff is the old patch's when the change is a new one
  const next: ReviewDetail = Object.assign(
    {},
    changed.patch === undefined ? detail : omitDiff(detail),
    changed,
    { error: why },
  );

  const recommendation = fresh
    ? choices.find((choice) => choice.id === "revise-fresh")?.id
    : recommendAfterFailure(next, choices);

  // An earlier failure's line on the summary goes, so they don't stack
  const before =
    detail.error !== undefined && item.summary.startsWith(`${detail.error}\n\n`)
      ? item.summary.slice(detail.error.length + 2)
      : item.summary;

  const made = yield* held.hold({
    key: `${context.run}:settle`,
    kind: "review",
    coordinator: item.coordinator,
    title: item.title,
    summary: `${why}\n\n${before}`,
    choices,
    ...(recommendation !== undefined && { recommendation }),
    about: { ...item.about, run: context.run },
    detail: next,
  });

  yield* log.warn(`Held again: ${why}`);

  return outcome("held", why, [
    Output.cases.Held.make({ held: made.id, title: made.title, summary: why }),
  ]);
});

const lastLines = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-10)
    .join("\n");

const describeCommits = (commits: ReadonlyArray<ReviewCommit>) =>
  commits.map((each) => `${each.sha.slice(0, 8)} ${each.subject}`).join("\n");

/**
 * The kept worktree's commits as they are now, which must be the very ones he
 * was shown (`detail.commits`) before anything is pushed from it: the builder's
 * session stays open on it and may have gone on. `same` says whether they are.
 */
const shown = Effect.fnUntraced(function* (detail: ReviewDetail) {
  const checkouts = yield* Checkouts;
  const kept = yield* keptWorktree(detail);

  if (Option.isNone(kept))
    return yield* new Cannot({
      message: `The worktree it was made in isn't on this machine any more (${detail.worktree ?? "none was kept"})`,
    });

  const worktree = kept.value;

  const commits = yield* checkouts.commits(worktree).pipe(
    Effect.map((list) =>
      list.map((each) => ({
        sha: each.sha,
        subject: each.subject,
        message: each.message,
      })),
    ),
    Effect.mapError((error) => new Cannot({ message: error.message })),
  );

  const same =
    commits.length === detail.commits.length &&
    commits.every((each, at) => each.sha === detail.commits[at]?.sha);

  return { worktree, commits, same };
});

/**
 * The kept worktree's change as a patch, once its commits are checked to be
 * the ones he was shown. The patch is cut at the commit that was checked, so
 * nothing newer can slip in after.
 */
const verified = Effect.fnUntraced(function* (detail: ReviewDetail) {
  const git = yield* Git.make;
  const { worktree, commits, same } = yield* shown(detail);

  const patch = yield* patchOf(
    git,
    worktree,
    worktree.base,
    commits.at(-1)?.sha,
  ).pipe(Effect.mapError((error) => new Cannot({ message: error.message })));

  if (!same) {
    const stored = storedPatch(patch);

    return yield* new Changed({
      message: `The change moved since you saw it. The kept worktree now has:\n${describeCommits(commits)}`,
      commits,
      patch: stored.patch,
      ...(stored.partial !== undefined && { partial: stored.partial }),
      ...(yield* diffOf(git, worktree, worktree.base, commits.at(-1)?.sha)),
      ...(yield* semanticOf(git, worktree, worktree.base, commits.at(-1)?.sha)),
    });
  }

  return { worktree, head: commits.at(-1)?.sha, patch, commits };
});

/** A patch to apply and the commits it was made from, without the builder's run trailers. */
const toApply = (patch: string, commits: ReadonlyArray<ReviewCommit>) => ({
  patch: withoutRunTrailers(patch),
  commits: withoutRunTrailersOf(commits),
});

/**
 * The change to apply: the stored patch, or all of the kept worktree's commits
 * when the store cut it short. A stored patch lands only when every file in it
 * can be named, as the sheet names them: what he approved is what he saw.
 */
const patchFor = Effect.fnUntraced(function* (detail: ReviewDetail) {
  if (detail.partial !== true) {
    const unnamed = filesOf(detail.patch).filter(
      ({ warning }) => warning !== undefined,
    );

    if (unnamed.length > 0)
      return yield* new Cannot({
        message: `The change has ${unnamed.length === 1 ? "a file" : "files"} Upkeep can't read the name of, so it wasn't landed: ${unnamed.map(({ path }) => path).join(", ")}`,
      });

    return toApply(detail.patch, detail.commits);
  }

  const found = yield* verified(detail).pipe(
    Effect.mapError((error) =>
      error instanceof Cannot
        ? new Cannot({
            message: `Only part of the change was kept. ${error.message}`,
          })
        : error,
    ),
  );

  return toApply(found.patch, found.commits);
});

/**
 * Puts the kept worktree's commits onto the fresh checkout by rebasing them
 * over its tip, for a patch that `git am` couldn't apply. The commits are
 * checked against what he was shown first, and lose the builder's run trailer
 * as the patch does.
 */
const rebased = Effect.fnUntraced(function* (
  detail: ReviewDetail,
  tree: Worktree,
  env: Readonly<Record<string, string>>,
) {
  const git = yield* Git.make;
  const { head } = yield* verified(detail);

  if (head === undefined)
    return yield* new Cannot({ message: "The kept worktree has no commits" });

  const done = yield* git.attempt(
    [
      "rebase",
      "--quiet",
      "--onto",
      "HEAD",
      detail.base,
      head,
      "--exec",
      `git log -1 --format=%B | grep -v '^${madeByTrailer}:' | git commit --quiet --no-verify --allow-empty --amend -F -`,
    ],
    { cwd: tree.path, env },
  );

  if (done.exitCode !== 0) {
    yield* git.attempt(["rebase", "--abort"], { cwd: tree.path });

    return yield* new Cannot({
      message: `The change doesn't apply to ${detail.branch} any more, even rebased: ${lastLines(`${done.stdout}\n${done.stderr}`)}`,
    });
  }
});

/** Whether the worktree's tip no longer holds the commit the change was made on, as after a rebase onto the branch's parent. */
const rewritten = Effect.fnUntraced(function* (tree: Worktree, base: string) {
  const git = yield* Git.make;

  const found = yield* rewrittenSince(git, tree.path, base).pipe(
    Effect.mapError((error) => new Cannot({ message: error.message })),
  );

  if (Result.isFailure(found))
    return yield* new Cannot({
      message: `Couldn't tell whether the kept worktree was rebased: ${lastLines(found.failure)}`,
    });

  return found.success;
});

/** Whether the worktree's own commits hold a merge, as after merging the base branch in. */
const merged = Effect.fnUntraced(function* (tree: Worktree, base: string) {
  const git = yield* Git.make;

  const found = yield* mergedSince(git, tree.path, base).pipe(
    Effect.mapError((error) => new Cannot({ message: error.message })),
  );

  if (Result.isFailure(found))
    return yield* new Cannot({
      message: `Couldn't tell whether the kept worktree holds a merge: ${lastLines(found.failure)}`,
    });

  return found.success;
});

/**
 * Whether a patch can't carry the change, so only a push of the kept
 * worktree's own commits lands it: it was rebased, or it holds a merge.
 * Nothing is known of a change whose worktree isn't on this machine.
 */
const unpatchable = Effect.fnUntraced(function* (detail: ReviewDetail) {
  const kept = yield* keptWorktree(detail);

  if (Option.isNone(kept)) return false;

  return (
    (yield* rewritten(kept.value, detail.base)) ||
    (yield* merged(kept.value, detail.base))
  );
});

/**
 * Whether some of the shown commits are already on the remote, which a change
 * made on top of the branch never has: it was rebased or merged onto history
 * the remote holds, so applying its patch would repeat that history. Only
 * answerable while this machine still has the commits.
 */
const publishedAlready = Effect.fnUntraced(function* (
  detail: ReviewDetail,
  tree: Worktree,
) {
  const git = yield* Git.make;
  const shas = detail.commits.map((each) => each.sha);

  if (shas.length === 0) return false;

  const left = yield* git
    .attempt(["rev-list", "--count", ...shas, "--not", "--remotes=origin"], {
      cwd: tree.path,
    })
    .pipe(Effect.mapError((error) => new Cannot({ message: error.message })));

  return left.exitCode === 0 && Number(left.stdout.trim()) < shas.length;
});

/**
 * Lands a rebase or a merge: the kept worktree's tip, checked to be the commit
 * he was shown, is pushed as it is to the branch, leased on the tip the change
 * started from (`detail.base`), so anything pushed to the branch since is
 * never overwritten. Only a rebase needs force: a merge on that tip is a
 * fast-forward. Nothing is applied or validated: what lands is the very
 * history he saw.
 */
const pushShown = Effect.fnUntraced(function* (
  detail: ReviewDetail,
  context: StepContext,
  whose: Whose,
) {
  const checkouts = yield* Checkouts;
  const log = yield* RunLog;
  const found = yield* shown(detail);

  if (!found.same) {
    // Says what the worktree holds now, for the review to be held again with that
    yield* verified(detail);

    return yield* new Cannot({ message: "The change moved since you saw it" });
  }

  const { worktree } = found;

  if (worktree.remoteTip !== detail.base)
    return yield* new Unpushed({
      message: `The kept worktree was made from ${worktree.remoteTip ?? "no tip"}, not the ${detail.base} the review was made on`,
    });

  const force = yield* rewritten(worktree, detail.base);

  yield* log.info(
    `Pushing ${force ? `the rebased ${detail.branch}` : `the approved commits to ${detail.branch}`}, leased on ${detail.base}`,
  );

  return yield* checkouts
    .push(worktree, {
      whose,
      branch: detail.branch,
      run: context.run,
      hold: context.hold,
      force,
      stamp: "none",
    })
    .pipe(
      Effect.catchTag("PushRejected", (error) =>
        Effect.fail(
          error.reason === "moved"
            ? new Unpushed({
                message: `${detail.branch} moved since the change was made, so nothing was pushed over it: ${error.message}`,
              })
            : new Cannot({ message: error.message }),
        ),
      ),
      Effect.mapError((error) =>
        error instanceof Unpushed || error instanceof Cannot
          ? error
          : new Cannot({ message: error.message }),
      ),
    );
});

/**
 * One go at landing: a fresh checkout of the branch's current tip, the patch
 * applied onto it, validated, and pushed.
 */
const attempt = Effect.fnUntraced(function* (
  detail: ReviewDetail,
  change: ReturnType<typeof toApply>,
  context: StepContext,
  whose: Whose,
) {
  const checkouts = yield* Checkouts;
  const git = yield* Git.make;
  const log = yield* RunLog;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const tree = yield* checkouts
        .worktree({
          repo: detail.repo,
          ref: detail.branch,
          name: "review",
          run: context.run,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new Cannot({
                message: `Couldn't check out ${detail.repo} ${detail.branch}: ${error.message}`,
              }),
          ),
        );

      const author = yield* Git.identityEnv(git, tree.path);

      if (yield* publishedAlready(detail, tree))
        return yield* new Unpushed({
          message: `The change was rebased or merged onto history ${detail.branch} already has, so its patch can't land, and its kept worktree isn't here to push (${detail.worktree ?? "none was kept"}${detail.machine === undefined ? "" : ` on ${detail.machine}`})`,
        });

      const applied = yield* applyPatch(
        git,
        tree,
        change.patch,
        author,
        change.commits,
      );

      if (applied.exitCode !== 0) {
        // The kept worktree is here: its commits can be rebased over the new tip instead
        if (Option.isNone(yield* keptWorktree(detail)))
          return yield* new Unapplied({
            message: `The change doesn't apply to ${detail.branch} any more: ${lastLines(`${applied.stdout}\n${applied.stderr}`)}`,
          });

        yield* log.info(
          `The patch doesn't apply to ${detail.branch}, rebasing the kept worktree's commits over it`,
        );

        yield* rebased(detail, tree, author);
      }

      const env = {
        MISE_TRUSTED_CONFIG_PATHS: tree.path,
        MISE_YES: "1",
        CI: "1",
      };

      // Read from the file: `mise tasks ls` runs the templates the change wrote
      const command = validation(
        detail.validateCmd,
        (yield* miseTasks(tree.path)).includes("check"),
      );

      if (command === undefined)
        yield* log.info("Landing without validation: it has no check task");
      else {
        yield* log.info(`Validating with ${command}`);

        yield* checkouts.install(tree).pipe(
          Effect.mapError(
            (error) =>
              new Cannot({
                message: `Couldn't set up to validate: ${error.message}`,
              }),
          ),
        );

        const ran = yield* git.code("sh", ["-c", command], {
          cwd: tree.path,
          env,
        });

        if (ran.exitCode !== 0)
          return yield* new Cannot({
            message: `\`${command}\` failed: ${lastLines(`${ran.stdout}\n${ran.stderr}`)}`,
          });
      }

      return yield* checkouts
        .push(tree, {
          whose,
          branch: detail.branch,
          run: context.run,
          hold: context.hold,
        })
        .pipe(
          Effect.catchTag("PushRejected", (error) =>
            Effect.fail(
              error.reason === "moved"
                ? new Moved({ message: error.message })
                : new Cannot({ message: error.message }),
            ),
          ),
          Effect.mapError((error) =>
            error instanceof Moved || error instanceof Cannot
              ? error
              : new Cannot({ message: error.message }),
          ),
        );
    }),
  );
});

/** A change that lands as a patch: applied onto a fresh checkout of the branch, validated and pushed, again on its new tip when it moved. */
const byPatch = Effect.fnUntraced(function* (
  detail: ReviewDetail,
  context: StepContext,
  whose: Whose,
) {
  const log = yield* RunLog;

  return yield* patchFor(detail).pipe(
    Effect.flatMap((change) =>
      whileMoved(
        attempt(detail, change, context, whose).pipe(
          Effect.tapError((error) =>
            error instanceof Moved
              ? log.warn(
                  `${detail.branch} moved while landing, applying again on its new tip`,
                )
              : Effect.void,
          ),
        ),
        (error) => error instanceof Moved,
      ),
    ),
    Effect.mapError((error) =>
      error instanceof Moved
        ? new Cannot({
            message: `${detail.branch} kept moving: ${error.message}`,
          })
        : error,
    ),
  );
});

const approve = Effect.fnUntraced(function* (
  answered: Answered,
  context: StepContext,
) {
  const log = yield* RunLog;
  const { item, detail } = answered;

  yield* log.info(`Landing ${item.title} on ${detail.repo} ${detail.branch}`);

  const needsPush = yield* unpatchable(detail).pipe(Effect.result);

  // Such a change is pushed from its worktree or not landed: a machine without
  // the worktree can't tell one apart, so the change says
  const asItIs =
    detail.rebased === true ||
    (Result.isSuccess(needsPush) && needsPush.success);

  const whose = whoseAnswered(item.answer, [detail.base]);

  const landed = yield* (
    asItIs
      ? pushShown(detail, context, whose)
      : Result.isFailure(needsPush)
        ? Effect.fail(needsPush.failure)
        : byPatch(detail, context, whose)
  ).pipe(Effect.result);

  if (Result.isFailure(landed)) {
    const error = landed.failure;
    const why = `It didn't land: ${error.message}`;

    // Approved away from the builder's machine, while it was off: only the kept
    // worktree there can rebase the commits now, so the change no longer says
    // it isn't a rebase, which places the next Approve on that machine
    if (error instanceof Unapplied && detail.rebased === false) {
      const { machine: here } = yield* CurrentRun;

      if (detail.machine !== undefined && detail.machine !== here) {
        const machines = yield* Machines;

        const builder = yield* machines.get({ machine: detail.machine }).pipe(
          Effect.map((found) => found.name ?? found.id),
          Effect.orElseSucceed(() => detail.machine),
        );

        const { rebased: _rebased, ...unsure } = detail;

        return yield* rehold(
          { ...answered, detail: unsure },
          context,
          `${why}\n\nApproving it again needs ${builder} to be on: only the worktree kept there can rebase it.`,
        );
      }
    }

    // The change isn't what he saw: held again showing what it is now
    return error instanceof Changed
      ? yield* rehold(
          answered,
          context,
          why,
          {
            commits: error.commits,
            patch: error.patch,
            ...(error.partial !== undefined && { partial: error.partial }),
            ...(error.diff !== undefined && { diff: error.diff }),
            ...(error.semantic !== undefined && { semantic: error.semantic }),
          },
          asItIs,
        )
      : yield* rehold(
          answered,
          context,
          why,
          {},
          asItIs || error instanceof Unpushed,
        );
  }

  if (!("sha" in landed.success)) {
    yield* log.info("Held: the change would have gone to the branch");

    return outcome("done", `Would land ${item.title} on ${detail.branch}`);
  }

  yield* releaseBuilder(detail);

  if (item.about.thread !== undefined)
    yield* tellLanded({
      inbox: yield* Inbox,
      thread: item.about.thread,
      coordinator: item.coordinator,
      repo: detail.repo,
      branch: detail.branch,
      sha: landed.success.sha,
    });

  return outcome(
    "done",
    `Landed ${item.title} on ${detail.repo} ${detail.branch} at ${landed.success.sha}`,
    [landed.success],
  );
});

const drop = Effect.fnUntraced(function* (answered: Answered) {
  const log = yield* RunLog;

  const released = yield* releaseBuilder(answered.detail);

  yield* log.info(
    released ? "Released the kept worktree" : "No kept worktree was left here",
  );

  return outcome("done", `Dropped ${answered.item.title}`);
});

/** What a fresh builder is told: the earlier attempt, and what he asked for. */
const freshPrompt = (answered: Answered, note: string, applied: boolean) => {
  const { item, detail } = answered;

  return [
    `You're making a change to ${detail.repo}, for the branch ${detail.branch}. An earlier builder made one, and it was sent back.`,
    `What it was for: ${detail.reason ?? item.title}`,
    `What the earlier builder said it did: ${detail.agentSummary ?? item.summary}`,
    ...(detail.reviewNotes === undefined
      ? []
      : [`What a reviewer raised about it:\n${detail.reviewNotes}`]),
    `What the user asked for:\n${note === "" ? "(no note: make it right)" : note}`,
    applied
      ? `The earlier attempt's commits are already in this checkout (see git log), for you to build on or redo:\n${describeCommits(detail.commits)}`
      : `The earlier attempt wasn't applied to ${detail.branch}'s current tip, so this checkout doesn't have it. Its commits were:\n${describeCommits(detail.commits)}`,
    "Make the change in this checkout, commit it, and end with your outcome block.",
  ].join("\n\n");
};

/**
 * The earlier change as a patch to apply: the stored one, or the kept
 * worktree's own when the store cut it short and it's here. None for one a
 * patch can't carry, whose patch would repeat the base's commits as copies.
 */
const earlier = Effect.fnUntraced(function* (detail: ReviewDetail) {
  if (detail.rebased === true) return Option.none<ReturnType<typeof toApply>>();

  if (detail.partial !== true)
    return Option.some(toApply(detail.patch, detail.commits));

  const found = yield* verified(detail).pipe(Effect.result);

  if (Result.isSuccess(found))
    return Option.some(toApply(found.success.patch, found.success.commits));

  return found.failure instanceof Changed
    ? Option.some(toApply(found.failure.patch, found.failure.commits))
    : Option.none<ReturnType<typeof toApply>>();
});

/**
 * A fresh builder on a new checkout of the branch with the earlier change
 * applied to it (`git am --3way`), on whichever machine runs this. When it
 * isn't applied the builder starts on the clean checkout and is told so.
 */
const startFresh = Effect.fnUntraced(function* (
  answered: Answered,
  context: StepContext,
  note: string,
  base: Omit<AgentRequest, "prompt" | "on">,
) {
  const agent = yield* AgentRun;
  const checkouts = yield* Checkouts;
  const git = yield* Git.make;
  const log = yield* RunLog;
  const { detail } = answered;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const tree = yield* checkouts
        .worktree({
          repo: detail.repo,
          ref: detail.branch,
          name: "revise",
          run: context.run,
        })
        .pipe(
          Effect.mapError((error) =>
            failure(
              `Couldn't check out ${detail.repo} ${detail.branch}: ${error.message}`,
            ),
          ),
        );

      const change = yield* earlier(detail);

      const applied =
        Option.isSome(change) &&
        (yield* applyPatch(
          git,
          tree,
          change.value.patch,
          yield* Git.identityEnv(git, tree.path),
          change.value.commits,
        )).exitCode === 0;

      yield* log.info(
        applied
          ? "Applied the earlier change, starting a new builder on it"
          : "Starting a new builder on the clean branch, without the earlier change",
      );

      return yield* agent.run({
        ...base,
        prompt: freshPrompt(answered, note, applied),
        on: tree,
      });
    }),
  );
});

/**
 * What a resumed builder is told: what he asked for, and why the change came
 * back to it (a failed landing's error, the reviewer's notes), so a revise
 * with no note isn't a bare "revise". A turn that commits nothing ends the
 * settle without holding the change again.
 */
const resumePrompt = (answered: Answered, note: string) => {
  const { detail } = answered;

  return [
    note === ""
      ? "Your change was sent back to you to revise."
      : `Your change was sent back to you to revise. What the user asked for:\n${note}`,
    ...(detail.error === undefined
      ? []
      : [`Why it came back: ${detail.error}`]),
    ...(detail.reviewNotes === undefined
      ? []
      : [`What a reviewer said about it:\n${detail.reviewNotes}`]),
    "Revise it in this worktree and commit, then end with your outcome block. If there's nothing to change, commit nothing and say why in your outcome block: the change is then not held for review again.",
  ].join("\n\n");
};

const revise = Effect.fnUntraced(function* (
  answered: Answered,
  context: StepContext,
) {
  const agent = yield* AgentRun;
  const log = yield* RunLog;
  const { item, detail, choice } = answered;
  const note = item.answer?.text?.trim() ?? "";
  const resume = choice === "revise-resume";

  // A fresh builder has no leave to force-push just because the earlier change
  // couldn't land as a patch: it may have held a merge, and its own change is
  // read again when held
  const forced =
    detail.rebased === true && (resume || detail.rebase !== undefined);

  const base = {
    key: `${context.run}:revise`,
    coordinator: item.coordinator,
    role: "builder",
    output: "change",
    title: item.title.replace(/^Review( points)?: /, ""),
    why: detail.reason ?? item.title,
    repo: detail.repo,
    ...(item.about.subject !== undefined && { subject: item.about.subject }),
    // A revised review stays in its thread, with the checks Approve runs
    ...(item.about.thread !== undefined && {
      thread: item.about.thread,
      ...(detail.validateCmd !== undefined && {
        checks: [detail.validateCmd],
      }),
    }),
    findings: [],
    workspace: "checkout",
    ref: detail.branch,
    edits: true,
    reviewFirst: true,
    // A drift rebase sent back is still a rebase: it keeps its view, and its push over the tip read
    ...(detail.rebase !== undefined && { onto: detail.rebase.parent }),
    ...(forced && { force: true }),
  } as const;

  if (resume) {
    if (detail.session === undefined || detail.worktree === undefined)
      return yield* rehold(
        answered,
        context,
        "There's no builder session to resume. Start fresh instead.",
      );

    yield* log.info(`Sending the note to the builder, ${detail.session}`);

    const resumed = yield* Effect.scoped(
      agent.run({
        ...base,
        prompt: resumePrompt(answered, note),
        resume: { session: detail.session, worktree: detail.worktree },
      }),
    ).pipe(Effect.result);

    return Result.isFailure(resumed)
      ? yield* rehold(
          answered,
          context,
          `The builder couldn't be resumed: ${resumed.failure.message}. Start fresh instead.`,
        )
      : resumed.success.outcome;
  }

  yield* log.info("Starting a new builder with the note");

  const fresh = yield* startFresh(answered, context, note, base).pipe(
    Effect.result,
  );

  if (Result.isFailure(fresh))
    return yield* rehold(
      answered,
      context,
      `A new builder couldn't be started: ${fresh.failure.message}`,
    );

  yield* releaseBuilder(detail);

  return fresh.success.outcome;
});

export const act = Effect.fnUntraced(function* (
  _findings: ReadonlyArray<Finding>,
  input: StepInput<"review-settle">,
  context: StepContext,
) {
  const found = yield* read(input, context);

  if (Option.isNone(found)) return outcome("nothing", "Nothing to settle");

  const answered = found.value;

  // A pull request's push, and its edit, are their own
  if (answered.detail.pull !== undefined)
    return yield* settlePull(answered, answered.detail.pull);

  switch (answered.choice) {
    case "approve":
      return yield* approve(answered, context);
    case "drop":
      return yield* drop(answered);
    case "revise-resume":
    case "revise-fresh":
      return yield* revise(answered, context);
    default:
      return yield* failure(
        `${answered.choice} isn't an answer a review settles`,
      );
  }
});

export const step = defineStep<
  "review-settle",
  | AgentRun
  | Checkouts
  | ChildProcessSpawner.ChildProcessSpawner
  | CurrentRun
  | FileSystem.FileSystem
  | Held
  | Inbox
  | Machines
  | Path.Path
  | RunLog
  // A pull request's push, edit and what follows them
  | GitHubAccess
  | GitHubData
  | Sessions
>({ id: "review-settle", check, act });
