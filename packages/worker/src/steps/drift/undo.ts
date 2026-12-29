/**
 * Undoing a drift landing, and lifting the park it leaves, as a ByHand firing
 * of the drift automation from the Log's detail pane. Undo force-pushes the
 * branch's old tip back, leased on the tip the landing made, so it refuses
 * when the branch has moved since. It then leaves the branch alone in drift
 * (its per-branch state, which already holds when a branch was last found)
 * until its parent has a new commit or the park is lifted from the Log row.
 */
import { Service as Log } from "@upkeep/api/log/Service";
import type { RepoSlug } from "@upkeep/api/ids";
import { Fired } from "@upkeep/api/runs/Schema";
import type { StepContext } from "@upkeep/api/steps";
import { Clock, Effect, Option, Result, Schema } from "effect";
import { Checkouts } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import * as Branches from "./branches.ts";
import { mirrorOf } from "./repos.ts";
import { Whose } from "../../checkouts/Checkouts.ts";

/** What the Log's Undo and Unpark buttons send as the firing's payload. */
export const Request = Schema.Union([
  Schema.Struct({
    undo: Schema.Struct({
      branch: Schema.NonEmptyString,
      parent: Schema.NonEmptyString,
      /** The branch's tip before the landing, which Undo puts back. */
      oldTip: Schema.NonEmptyString,
      /** The tip the landing made, which the push is leased on. */
      newTip: Schema.NonEmptyString,
    }),
  }),
  Schema.Struct({
    unpark: Schema.Struct({
      branch: Schema.NonEmptyString,
      parent: Schema.NonEmptyString,
    }),
  }),
]);

export type Request = typeof Request.Type;

export const decodeRequest = Schema.decodeUnknownOption(Request);

const short = (sha: string) => sha.slice(0, 8);

const said = Effect.fnUntraced(function* (
  context: StepContext,
  text: string,
  level: "info" | "warn",
  data: typeof Schema.Json.Type,
  key: string,
) {
  const log = yield* Log;
  const current = yield* CurrentRun;

  yield* log.append({
    key: `${context.run}:${key}`,
    kind: "run",
    text,
    notable: true,
    level,
    coordinator: current.coordinator,
    run: context.run,
    automation: current.automation,
    data,
  });
});

/** Puts the old tip back, or says why it won't; the park is only set once it's back. */
const putBack = Effect.fnUntraced(function* (
  repo: RepoSlug,
  request: Extract<Request, { readonly undo: unknown }>["undo"],
  context: StepContext,
) {
  const checkouts = yield* Checkouts;
  const git = yield* Git.make;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const worktree = yield* checkouts.worktree({
        repo,
        ref: request.branch,
        name: "drift-undo",
        run: context.run,
      });

      if (worktree.remoteTip !== request.newTip)
        return Option.some(
          `moved since the rebase landed: it is at ${short(worktree.remoteTip ?? "")}, not ${short(request.newTip)}`,
        );

      const cwd = { cwd: worktree.path };
      const spec = `${request.oldTip}^{commit}`;

      const here = yield* git.attempt(["cat-file", "-e", spec], cwd);

      if (here.exitCode !== 0) {
        const fetched = yield* checkouts
          .fetchRef(repo, request.oldTip)
          .pipe(Effect.result);

        if (Result.isFailure(fetched))
          return Option.some(
            `the commit it was at, ${short(request.oldTip)}, isn't available any more`,
          );
      }

      yield* git.run(["reset", "--hard", "--quiet", request.oldTip], cwd);

      // Their undo puts back what was there, so nothing is written again
      const pushed = yield* checkouts.push(worktree, {
        whose: Whose.Rewrite(),
        branch: request.branch,
        run: context.run,
        hold: context.hold,
        force: true,
        stamp: "none",
      });

      return "sha" in pushed ? Option.none<string>() : Option.some("held");
    }),
  );
});

const withUndone = (
  stored: Branches.BranchesState,
  branch: string,
  now: number,
  parentTip: string | undefined,
): Branches.BranchesState => ({
  ...stored,
  [branch]: {
    foundAt: stored[branch]?.foundAt ?? now,
    ...(parentTip !== undefined && { undone: { parentTip } }),
  },
});

/** Who may ask for an Undo or Unpark: the dashboard and the CLI, the user's own hands. A session's or an event's firing is refused. */
const hands = new Set(["dashboard", "cli"]);

/**
 * Does what a firing's payload asks, for the one repository it names, when
 * the user's own hand fired it (the dashboard or the CLI); a request from any
 * other firing, or without a repository, is refused with a warning and does
 * nothing, and never falls back to every tracked repository.
 */
export const run = Effect.fn("drift.undo.run")(function* (
  request: Request,
  context: StepContext,
) {
  const current = yield* CurrentRun;
  const by = Fired.guards.ByHand(current.fired) ? current.fired.by : undefined;
  const repo = context.bindings.repo;
  const what = "undo" in request ? "undo" : "unpark";

  const branch =
    "undo" in request ? request.undo.branch : request.unpark.branch;

  const refuse = (why: string, key: string) =>
    said(
      context,
      `An ${what} request for ${branch} was refused: ${why}. Nothing was pushed.`,
      "warn",
      { refused: key },
      `refused:${branch}`,
    );

  if (by === undefined || !hands.has(by))
    return yield* refuse(
      "only the dashboard or the CLI may ask for one, and this run was fired some other way",
      "not fired by hand",
    );

  if (repo === undefined)
    return yield* refuse("it names no repository", "no repository");

  return yield* handle(repo, request, context);
});

export const handle = Effect.fn("drift.undo")(function* (
  repo: RepoSlug,
  request: Request,
  context: StepContext,
) {
  const state = yield* StepState;
  const now = yield* Clock.currentTimeMillis;

  const stored = Option.getOrElse(
    yield* state.get(Branches.branchesKey(repo), Branches.BranchesState),
    (): Branches.BranchesState => ({}),
  );

  if ("unpark" in request) {
    const { branch, parent } = request.unpark;

    if (!context.hold)
      yield* state.set(
        Branches.branchesKey(repo),
        Branches.BranchesState,
        withUndone(stored, branch, now, undefined),
      );

    return yield* said(
      context,
      `${repo} ${branch} is no longer parked: drift will look at it again, and rebase it onto ${parent} if it's behind.`,
      "info",
      { repo, branch, parent, unparked: true },
      `${branch}:unpark`,
    );
  }

  const { branch, parent, oldTip, newTip } = request.undo;

  // The parent's tip before anything is pushed: the park is lifted when it differs, so an undo that couldn't set one isn't done
  const parentTip = yield* mirrorOf(repo).pipe(
    Effect.flatMap((mirror) => Branches.tipOf(mirror, parent)),
    Effect.option,
  );

  if (Option.isNone(parentTip))
    return yield* said(
      context,
      `Undo refused: ${repo} ${branch} can't be parked because ${parent}'s tip couldn't be read. Nothing was pushed.`,
      "warn",
      { repo, branch, parent, refused: `${parent}'s tip couldn't be read` },
      `${branch}:undo`,
    );

  const tried = yield* putBack(repo, request.undo, context).pipe(Effect.result);

  const refused = Result.isFailure(tried)
    ? Option.some(tried.failure.message)
    : tried.success;

  if (Option.isSome(refused))
    return yield* said(
      context,
      `Undo refused: ${repo} ${branch} ${refused.value}. Nothing was pushed.`,
      "warn",
      { repo, branch, parent, refused: refused.value },
      `${branch}:undo`,
    );

  if (!context.hold)
    yield* state.set(
      Branches.branchesKey(repo),
      Branches.BranchesState,
      withUndone(stored, branch, now, parentTip.value),
    );

  return yield* said(
    context,
    `Undone. ${repo} ${branch} is back at ${short(oldTip)}, where it was before the rebase. Drift leaves this branch alone until ${parent} moves again.`,
    "info",
    {
      repo,
      branch,
      parent,
      undone: { oldTip, newTip, parentTip: parentTip.value },
    },
    `${branch}:undo`,
  );
});
