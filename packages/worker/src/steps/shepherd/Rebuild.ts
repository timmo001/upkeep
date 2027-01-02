/**
 * A held fix's worktree made again on a machine that hasn't got it, from the
 * patch stored with its held item: a fresh worktree of the branch at the
 * item's base with `git am` run over the patch. A held fix's worktree lives on
 * the machine that made it, which may be off when the user answers, so a
 * machine that can't open it is no reason to call the fix gone: without a
 * patch it waits for the machine that has it.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import type { MachineId, RepoSlug, RunId } from "@upkeep/api/ids";
import { Data, Effect, FileSystem, Result } from "effect";
import { Checkouts, type Worktree } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import type { HeldFix } from "./Store.ts";

/** How rebuilding a held fix's worktree here went. */
export type Rebuilt = Data.TaggedEnum<{
  /** The worktree, at the fix's tip. */
  Built: { readonly worktree: Worktree; readonly commit: string };
  /** Nothing to rebuild from: the machine that has the worktree has to settle it. */
  Waiting: { readonly machine: string };
  /** Rebuilding failed; `elsewhere` when the worktree is on another machine, which may still push it. */
  Failed: { readonly why: string; readonly elsewhere: boolean };
}>;

export const Rebuilt = Data.taggedEnum<Rebuilt>();

const lastLines = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-10)
    .join("\n");

/** Rebuilds the worktree of `heldFix` here, in the scope that closes it. */
export const rebuild = Effect.fnUntraced(function* (input: {
  readonly heldFix: HeldFix;
  readonly repo: RepoSlug;
  readonly number: number;
  /** Its branch is on a fork, so the fix's base may only be on the pull request's ref. */
  readonly fork: boolean;
  readonly machine: MachineId;
  readonly run: RunId;
}) {
  const held = yield* Held;
  const checkouts = yield* Checkouts;
  const fs = yield* FileSystem.FileSystem;
  const git = yield* Git.make;

  const detail = yield* held
    .detail({ held: input.heldFix.held })
    .pipe(Effect.orElseSucceed(() => null));

  const elsewhere =
    detail?.machine !== undefined && detail.machine !== input.machine
      ? detail.machine
      : undefined;

  // A cut patch isn't the fix, and a diff can't give back its commits
  const patch =
    detail === null || detail.partial === true || detail.patch.trim() === ""
      ? undefined
      : detail.patch;

  if (detail === null || patch === undefined)
    return elsewhere === undefined
      ? Rebuilt.Failed({
          why: "its worktree is gone and no patch was kept to rebuild it from",
          elsewhere: false,
        })
      : Rebuilt.Waiting({ machine: elsewhere });

  yield* checkouts.mirror(input.repo);

  // A mirror made on this machine has no fork's commits until the pull request's ref is fetched
  if (input.fork)
    yield* checkouts
      .fetchRef(input.repo, `refs/pull/${input.number}/head`)
      .pipe(Effect.ignore);

  const made = yield* checkouts
    .worktree({
      repo: input.repo,
      ref: detail.base,
      name: `shepherd-${input.number}`,
      run: input.run,
    })
    .pipe(Effect.result);

  if (Result.isFailure(made))
    return Rebuilt.Failed({
      why: `the fix's base ${detail.base} isn't there to rebuild it on: ${made.failure.message}`,
      elsewhere: elsewhere !== undefined,
    });

  const worktree = made.success;
  const file = yield* fs.makeTempFileScoped({ suffix: ".patch" });

  yield* fs.writeFileString(file, patch);

  const name = yield* git.attempt(["config", "user.name"], {
    cwd: worktree.path,
  });

  const email = yield* git.attempt(["config", "user.email"], {
    cwd: worktree.path,
  });

  const applied = yield* git.attempt(
    ["am", "--3way", "--keep-cr", "--quiet", file],
    {
      cwd: worktree.path,
      env:
        name.exitCode === 0 && email.exitCode === 0
          ? {}
          : {
              GIT_COMMITTER_NAME: "Upkeep",
              GIT_COMMITTER_EMAIL: "upkeep@users.noreply.github.com",
            },
    },
  );

  if (applied.exitCode !== 0) {
    yield* git.attempt(["am", "--abort"], { cwd: worktree.path });

    return Rebuilt.Failed({
      why: `the patch doesn't apply to ${detail.base}: ${lastLines(`${applied.stdout}\n${applied.stderr}`)}`,
      elsewhere: elsewhere !== undefined,
    });
  }

  const commit = (yield* git.run(["rev-parse", "HEAD"], {
    cwd: worktree.path,
  })).trim();

  return Rebuilt.Built({ worktree, commit });
});
