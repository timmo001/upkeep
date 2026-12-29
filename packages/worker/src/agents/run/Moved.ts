/**
 * What a run does when its rebase's push is refused because the branch moved
 * since the run read it (`branchMoved`): another run pushed it, or someone did
 * by hand. That isn't a failure. It fetches and looks at the branch again: when
 * the branch already has the parent's tip the run rebased onto, there's nothing
 * left to do. Otherwise it replays the branch's commits onto the parent once
 * more from the new tip and pushes that if the rebase is clean, and gives up
 * quietly for the next firing if it isn't, if the branch moves again, or if it
 * is gone.
 */
import type { RunId } from "@upkeep/api/ids";
import { Sha } from "@upkeep/api/ids";
import { Effect, FileSystem, Option, Schema } from "effect";
import {
  type Interface as CheckoutsInterface,
  type Pushed,
  type Worktree,
} from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import { branchMoved } from "../../steps/drift/Problem.ts";
import * as Rebase from "./Rebase.ts";
import { Whose } from "../../checkouts/Checkouts.ts";

export type Settled =
  /** The branch already has what the run wanted. */
  | { readonly kind: "current"; readonly tip: Sha }
  /** The rebase was redone on the branch's new tip and pushed. */
  | {
      readonly kind: "landed";
      readonly pushed: Pushed;
      readonly rebase: Rebase.Inspection["rebase"];
      /** The branch's tip the retry started from, which the lease held it to. */
      readonly oldTip: Sha;
    }
  /** Left for the next firing, with why. */
  | { readonly kind: "gave-up"; readonly why: string };

const decodeSha = Schema.decodeSync(Sha);

const remoteOf = (branch: string) => `refs/remotes/origin/${branch}`;

/** What it reads and writes the repository through, as the caller holds them. */
export interface Deps {
  readonly checkouts: CheckoutsInterface;
  readonly git: Git.Git;
  readonly fs: FileSystem.FileSystem;
}

export interface Input {
  /** The checkout the rebase was made in. */
  readonly worktree: Worktree;
  readonly branch: string;
  /** The branch the rebase went onto. */
  readonly parent: string;
  /** The parent's commit it went onto: what the branch has to contain. */
  readonly wanted: string;
  readonly run: RunId;
}

export const settle = Effect.fn("Moved.settle")(function* (
  deps: Deps,
  input: Input,
) {
  const { checkouts, git, fs } = deps;
  const { worktree, branch, parent } = input;
  const cwd = worktree.path;

  yield* checkouts.mirror(worktree.repo);

  const read = yield* git.attempt(
    ["rev-parse", "--verify", "--quiet", `${remoteOf(branch)}^{commit}`],
    { cwd },
  );

  if (read.exitCode !== 0)
    return {
      kind: "gave-up",
      why: `${branch} is no longer on the remote`,
    } satisfies Settled;

  const tip = decodeSha(read.stdout.trim());

  const has = yield* git.attempt(
    ["merge-base", "--is-ancestor", input.wanted, tip],
    { cwd },
  );

  if (has.exitCode === 0) return { kind: "current", tip } satisfies Settled;

  yield* git.run(["checkout", "--quiet", "--detach", tip], { cwd });

  const env = yield* Git.identityEnv(git, cwd);

  const replayed = yield* git.attempt(["rebase", "--quiet", remoteOf(parent)], {
    cwd,
    env,
  });

  if (replayed.exitCode !== 0) {
    yield* git.attempt(["rebase", "--abort"], { cwd });

    return {
      kind: "gave-up",
      why: `${branch} no longer replays onto ${parent} without a conflict`,
    } satisfies Settled;
  }

  const head = decodeSha(
    (yield* git.run(["rev-parse", "HEAD"], { cwd })).trim(),
  );

  if (head === tip) return { kind: "current", tip } satisfies Settled;

  const moved = { ...worktree, base: tip, remoteTip: tip };

  const inspected = yield* Rebase.inspect(git, fs, moved, parent).pipe(
    Effect.option,
  );

  if (Option.isNone(inspected) || !inspected.value.clean)
    return {
      kind: "gave-up",
      why: `${branch}'s rebase onto ${parent} from its new tip isn't one to push unasked`,
    } satisfies Settled;

  const pushed = yield* checkouts
    .push(moved, {
      whose: Whose.Rewrite(),
      branch,
      run: input.run,
      hold: false,
      force: true,
      stamp: "head",
    })
    .pipe(
      Effect.map(Option.some),
      Effect.catchTag("PushRejected", (error) =>
        branchMoved(error) ? Effect.succeedNone : Effect.fail(error),
      ),
    );

  if (Option.isNone(pushed) || !("sha" in pushed.value))
    return {
      kind: "gave-up",
      why: `${branch} moved again`,
    } satisfies Settled;

  return {
    kind: "landed",
    pushed: pushed.value,
    rebase: inspected.value.rebase,
    oldTip: tip,
  } satisfies Settled;
});
