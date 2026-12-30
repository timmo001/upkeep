/**
 * `skill-maintenance`, built from a clean worktree of the shared skills
 * repository's default branch on every run, so it runs the latest pushed
 * version: install, then `mise exec -- bun run build`, giving
 * `dist/skill-maintenance`. A build that fails fails the step for good.
 */
import type { RepoSlug, RunId } from "@upkeep/api/ids";
import { StepFailed } from "@upkeep/api/steps";
import { Effect, FileSystem, Predicate } from "effect";
import {
  Checkouts,
  type Worktree,
  type ForeignCommit,
  type InstallFailed,
  type InvalidInput,
  type PushRejected,
} from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import { RunLog } from "../../runtime/RunLog.ts";

export const failure = (message: string, transient: boolean) =>
  new StepFailed({ step: "skills", message, transient });

/** What Checkouts can fail with, as the step's failure: a git failure may pass, the rest won't. */
export const ofCheckouts = (
  error:
    Git.GitFailed | InvalidInput | InstallFailed | ForeignCommit | PushRejected,
) =>
  failure(
    error.message,
    Predicate.isTagged(error, "GitFailed") ||
      (Predicate.isTagged(error, "PushRejected") &&
        (error.reason === "moved" || error.reason === "other")),
  );

export interface Built {
  readonly worktree: Worktree;
  readonly binary: string;
  /** Where mise may trust configs, so it runs in worktrees without asking. */
  readonly trusted: string;
}

const lastLines = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-10)
    .join("\n");

export const environment = (built: Pick<Built, "trusted">) => ({
  MISE_TRUSTED_CONFIG_PATHS: built.trusted,
  MISE_YES: "1",
  GIT_TERMINAL_PROMPT: "0",
  // Its own git runs no hooks or filters of the checkout's either
  ...Git.gitEnv(),
});

export const build = Effect.fn("skills.build")(function* (
  repo: RepoSlug,
  run: RunId,
) {
  const checkouts = yield* Checkouts;
  const fs = yield* FileSystem.FileSystem;
  const git = yield* Git.make;
  const log = yield* RunLog;

  const worktree = yield* checkouts
    .worktree({ repo, name: "skills", run, outside: "a nightly update" })
    .pipe(Effect.mapError(ofCheckouts));

  yield* checkouts.install(worktree).pipe(Effect.mapError(ofCheckouts));

  const built = { worktree, trusted: worktree.path };

  const out = yield* git
    .code("mise", ["exec", "--", "bun", "run", "build"], {
      cwd: worktree.path,
      env: environment(built),
    })
    .pipe(Effect.mapError((error) => failure(error.message, true)));

  if (out.exitCode !== 0)
    return yield* failure(
      `Building skill-maintenance in ${repo} failed: ${lastLines(`${out.stdout}\n${out.stderr}`)}`,
      false,
    );

  const binary = `${worktree.path}/dist/skill-maintenance`;

  if (!(yield* fs.exists(binary).pipe(Effect.orDie)))
    return yield* failure(
      `${repo}'s build made no dist/skill-maintenance`,
      false,
    );

  yield* log.info(`Built skill-maintenance from ${repo}`);

  return { ...built, binary } satisfies Built;
});

export interface Ran {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs `skill-maintenance` in its worktree, its output kept and written to
 * the run's log afterwards, stdout as info and stderr as warnings.
 */
export const maintain = Effect.fn("skills.maintain")(function* (
  built: Built,
  args: ReadonlyArray<string>,
  options: {
    readonly env?: Readonly<Record<string, string>>;
    /** Keep stdout out of the log, for a report printed as JSON. */
    readonly quiet?: boolean;
  } = {},
) {
  const git = yield* Git.make;
  const log = yield* RunLog;

  const out = yield* git
    .code(built.binary, args, {
      cwd: built.worktree.path,
      env: { ...environment(built), ...options.env },
    })
    .pipe(Effect.mapError((error) => failure(error.message, true)));

  if (options.quiet !== true)
    for (const line of out.stdout.split("\n"))
      if (line.trim() !== "") yield* log.info(line);

  for (const line of out.stderr.split("\n"))
    if (line.trim() !== "") yield* log.warn(line);

  return out satisfies Ran;
});

/** The last few lines of a command's output, for a failure's message. */
export const tail = (ran: Ran) => lastLines(`${ran.stdout}\n${ran.stderr}`);
