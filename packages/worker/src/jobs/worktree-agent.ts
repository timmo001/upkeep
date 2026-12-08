/**
 * An agent session in a worktree of its own: the clean checkout it starts
 * from, the time-boxed `opencode run` it works in, and the push that lands
 * what it made. Skill changes and the wiki share them, so a held change and
 * a filed wiki entry are made the same way.
 */
import { Api } from "@timmo001/effect-gh";
import {
  Effect,
  FileSystem,
  Option,
  Path,
  Schedule,
  Schema,
  Semaphore,
} from "effect";
import * as Lane from "../Lane";
import * as RunLog from "../RunLog";
import * as Worktrees from "../Worktrees";
import { signed } from "./agent";
import { run, usesMise } from "./bump";

export type Options = { readonly cwd: string; readonly trusted: string };

const RepositoryInfo = Schema.Struct({ default_branch: Schema.String });

/** The repository's default branch. */
export const defaultBranch = (repo: string) =>
  Api.json({ endpoint: `repos/${repo}`, method: "GET" }, RepositoryInfo).pipe(
    Effect.map(({ default_branch }) => default_branch),
  );

/**
 * A clean worktree of the default branch for an agent: the work's own, named
 * by `kind` and `id`, reset to the tip when it's already there.
 */
export const prepare = Effect.fnUntraced(function* (
  repo: string,
  kind: string,
  id: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const trusted = yield* Worktrees.root;
  const branch = yield* defaultBranch(repo);
  const own = yield* Worktrees.forAgent(kind, false, id.slice(0, 8));

  const directory = yield* Worktrees.checkout(repo, branch, own.place(repo));

  const options = { cwd: directory, trusted };

  // As in a heal, the agent's shell runs in OpenCode's service, which would
  // ask before trusting a new checkout's mise config
  if (yield* usesMise(directory))
    yield* run("mise", ["trust"], { cwd: directory, trusted: "" });

  if (yield* fs.exists(path.join(directory, "bun.lock")))
    yield* run(
      "mise",
      ["exec", "--", "bun", "install", "--frozen-lockfile"],
      options,
    );

  const base = (yield* run("git", ["rev-parse", "HEAD"], options)).trim();

  return { directory, branch, base, options };
});

/**
 * A folder of its own for an agent that works across several repositories,
 * such as the wiki's notes beside the code it writes about, and a way to
 * check each out in it, as `<owner>/<name>`, at its default branch's tip.
 * Discard the folder when the agent is done.
 */
export const sideBySide = Effect.fnUntraced(function* (kind: string) {
  const path = yield* Path.Path;
  const trusted = yield* Worktrees.root;
  const own = yield* Worktrees.forAgent(kind, true);
  const folder = own.folder ?? path.join(trusted, kind);

  const checkout = Effect.fnUntraced(function* (repo: string) {
    const branch = yield* defaultBranch(repo);

    const directory = yield* Worktrees.checkout(repo, branch, own.place(repo));

    // The agent's shell runs in OpenCode's service, which would ask before
    // trusting a new worktree's mise config
    if (yield* usesMise(directory))
      yield* run("mise", ["trust"], { cwd: directory, trusted: "" });

    return { repo, directory, branch, options: { cwd: directory, trusted } };
  });

  return { folder, trusted, checkout };
});

/** Run the agent in its session, for at most its minutes. */
export const work = Effect.fnUntraced(function* (
  opencode: string,
  session: string,
  title: string,
  text: string,
  minutes: number,
  options: Options,
) {
  // The lane is free for the next run once the agent is going
  yield* Lane.release;

  const outcome = yield* run(
    opencode,
    [
      "run",
      "--auto",
      "--session",
      session,
      "--title",
      title,
      yield* signed(opencode, session, text, options),
    ],
    options,
  ).pipe(
    Effect.as(undefined),
    Effect.catch((error) =>
      Effect.succeed(
        `The agent stopped: ${error instanceof Error ? error.message : String(error)}`,
      ),
    ),
    Effect.timeoutOption(`${minutes} minutes`),
    Effect.map(
      Option.getOrElse(() => `The agent ran out of its ${minutes} minutes`),
    ),
  );

  if (outcome !== undefined) yield* RunLog.warn(outcome);

  return outcome ?? null;
});

// One push at a time to a repository from this worker. Agents run side by
// side and often finish together, and a push's pre-push hook can run the
// repository's whole validation after git has read the branch, so another
// push landing meanwhile rejects it however often it's retried
const pushLocks = new Map<string, Semaphore.Semaphore>();

const pushLockOf = (repo: string) => {
  const key = repo.toLowerCase();
  const found = pushLocks.get(key);

  if (found !== undefined) return found;

  const lock = Semaphore.makeUnsafe(1);
  pushLocks.set(key, lock);

  return lock;
};

/**
 * Push the checkout's HEAD once, in turn with this worker's other pushes to
 * the repository, saying whether it landed. A rejected push is logged.
 */
export const pushOnce = (repo: string, branch: string, options: Options) =>
  run("git", ["push", "--quiet", "origin", `HEAD:${branch}`], options).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      RunLog.info(
        `The push to ${repo} didn't land: ${error instanceof Error ? error.message : String(error)}`,
      ).pipe(Effect.as(false)),
    ),
    Semaphore.withPermits(pushLockOf(repo), 1),
  );

/**
 * Push the checkout's HEAD, rebasing onto the branch when it moved. Pushes
 * from this worker take turns, and one from another worker can still move
 * the branch between the rebase and the push; that's tried a few more times.
 */
export const push = Effect.fnUntraced(function* (
  repo: string,
  branch: string,
  options: Options,
) {
  const attempt = run(
    "git",
    ["push", "--quiet", "origin", `HEAD:${branch}`],
    options,
  );

  yield* attempt.pipe(
    Effect.catch(() =>
      run(
        "git",
        ["pull", "--rebase", "--quiet", "origin", branch],
        options,
      ).pipe(
        Effect.andThen(attempt),
        Effect.retry({ schedule: Schedule.exponential("2 seconds"), times: 4 }),
      ),
    ),
    Semaphore.withPermits(pushLockOf(repo), 1),
  );

  return (yield* run("git", ["rev-parse", "HEAD"], options)).trim();
});
