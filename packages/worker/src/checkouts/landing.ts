/** Landing commits on a branch's current tip as a patch, again when it moved. */
import { Effect, FileSystem, Schedule } from "effect";
import { agentEntered } from "./block.ts";
import type { Worktree } from "./Checkouts.ts";
import type * as Git from "./Git.ts";

const retries = 4;
const backoff = "2 seconds";

/**
 * Applies the patch to the tree's HEAD with `git am --3way`, its lines kept
 * as they are: without `--keep-cr` git takes the carriage returns off, and
 * lands a file other than the one approved. A patch that doesn't apply is
 * aborted and told by the exit code; this fails only when git can't run.
 */
export const applyPatch = Effect.fnUntraced(function* (
  git: Git.Git,
  tree: Worktree,
  patch: string,
  author: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.makeTempFileScoped({ suffix: ".patch" });

  yield* fs.writeFileString(file, patch);
  agentEntered(tree.path);

  const applied = yield* git.attempt(
    ["am", "--3way", "--keep-cr", "--quiet", file],
    { cwd: tree.path, env: author },
  );

  if (applied.exitCode !== 0)
    yield* git.attempt(["am", "--abort"], { cwd: tree.path });

  return applied;
});

/** Runs a landing again, from a fresh tip each time, while it fails because the branch moved. */
export const whileMoved = <A, E, R>(
  landing: Effect.Effect<A, E, R>,
  moved: (error: E) => boolean,
) =>
  landing.pipe(
    Effect.retry({
      schedule: Schedule.exponential(backoff),
      times: retries,
      while: moved,
    }),
  );
