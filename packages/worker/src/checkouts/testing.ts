/**
 * Helpers for Checkouts' tests and Tear model: real `git` over a temporary
 * directory, with bare "origin" repositories on `file://`, the service's own
 * layer pointed at them, and a test clock set before the service builds (its
 * sweep reads it) so nothing jumps from 1970. Git's own config and clock are
 * pinned so a trial replays to the same commits.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- fixtures need synchronous real git and files, outside the service under test */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { BunServices } from "@effect/platform-bun";
import { RepoSlug } from "@upkeep/api/ids";
import { Effect, Layer, Option, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import { layer as checkoutsLayer } from "./Checkouts.ts";
import { GitAuth, layerAmbient } from "./GitAuth.ts";

export const start = Date.parse("2026-12-18T12:00:00.000Z");

const identity = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Agent",
  GIT_AUTHOR_EMAIL: "agent@example.test",
  GIT_COMMITTER_NAME: "Agent",
  GIT_COMMITTER_EMAIL: "agent@example.test",
  GIT_AUTHOR_DATE: "2026-12-18T12:00:00Z",
  GIT_COMMITTER_DATE: "2026-12-18T12:00:00Z",
};

Object.assign(process.env, identity);

export const repoSlug = Schema.decodeUnknownSync(RepoSlug);

/** Runs `git` in a directory and returns its trimmed stdout; throws with its stderr. */
export const sh = (cwd: string, args: ReadonlyArray<string>) => {
  const out = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, ...identity },
    stdout: "pipe",
    stderr: "pipe",
  });

  if (out.exitCode !== 0)
    throw new Error(`git ${args.join(" ")}: ${out.stderr.toString()}`);

  return out.stdout.toString().trim();
};

/** Like `sh`, but returns the exit code instead of throwing. */
export const tryGit = (cwd: string, args: ReadonlyArray<string>) =>
  Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, ...identity },
    stdout: "pipe",
    stderr: "pipe",
  }).exitCode;

export const tempRoot = () => mkdtempSync(`${tmpdir()}/upkeep-checkouts-`);

export const removeRoot = (root: string) =>
  rmSync(root, { recursive: true, force: true });

/** Where a repository's bare origin lives under `root`. */
export const originOf = (root: string, repo: string) =>
  `${root}/origins/${repo}.git`;

/** Commits `content` to `file` on `branch` of the origin from a clone of its own, as someone outside Upkeep; creates the branch from `main` when it's new. */
export const outsidePush = (
  root: string,
  repo: string,
  branch: string,
  file: string,
  content: string,
  message = `outside ${file}`,
  from = "main",
) => {
  const bare = originOf(root, repo);
  const clone = mkdtempSync(`${root}/outside-`);

  sh(root, ["clone", "--quiet", bare, clone]);

  if (
    tryGit(clone, ["rev-parse", "--verify", "--quiet", `origin/${branch}`]) ===
    0
  )
    sh(clone, ["checkout", "--quiet", "-B", branch, `origin/${branch}`]);
  else sh(clone, ["checkout", "--quiet", "-B", branch, `origin/${from}`]);

  writeFileSync(`${clone}/${file}`, content);
  sh(clone, ["add", "-A"]);
  sh(clone, ["commit", "--quiet", "-m", message]);
  sh(clone, ["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`]);

  const sha = sh(clone, ["rev-parse", "HEAD"]);

  rmSync(clone, { recursive: true, force: true });

  return sha;
};

/** A bare origin with one commit on `main`. */
export const seedOrigin = (root: string, repo: string) => {
  const bare = originOf(root, repo);

  mkdirSync(`${bare}/..`, { recursive: true });
  sh(root, ["init", "--quiet", "--bare", "-b", "main", bare]);

  const seed = mkdtempSync(`${root}/seed-`);

  sh(seed, ["init", "--quiet", "-b", "main"]);
  writeFileSync(`${seed}/README.md`, "# seed\n");
  sh(seed, ["add", "-A"]);
  sh(seed, ["commit", "--quiet", "-m", "Seed"]);
  sh(seed, ["push", "--quiet", bare, "main"]);
  rmSync(seed, { recursive: true, force: true });

  return repoSlug(repo);
};

/** A branch's tip on the origin, or undefined when it has none. */
export const tipOn = (root: string, repo: string, branch: string) => {
  const bare = originOf(root, repo);

  return tryGit(bare, [
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${branch}`,
  ]) === 0
    ? sh(bare, ["rev-parse", `refs/heads/${branch}`])
    : undefined;
};

/** Every commit message reachable from a branch of the origin, newest first. */
export const messagesOn = (root: string, repo: string, branch: string) =>
  sh(originOf(root, repo), ["log", "--format=%B%x1e", `refs/heads/${branch}`])
    .split("\x1e")
    .map((message) => message.trim())
    .filter((message) => message !== "");

/** The worktrees git lists for a mirror, excluding the mirror itself. */
export const listedWorktrees = (root: string, repo: RepoSlug) =>
  sh(`${root}/mirrors/${repo.toLowerCase()}.git`, [
    "worktree",
    "list",
    "--porcelain",
  ])
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .slice(1);

export interface Options {
  /** Where the test clock starts. */
  readonly now?: number;
  /** Where `{repo}` is cloned from, instead of `root`'s origins. */
  readonly remote?: string;
  /** Where git's tokens come from, instead of nowhere. */
  readonly auth?: Layer.Layer<GitAuth>;
}

/** The App's bot as these tests name it. */
export const bot = "acme-app[bot] <7+acme-app[bot]@users.noreply.github.com>";

/** A {@link GitAuth} with no token, on a server that names the App's bot. */
export const layerApp = Layer.succeed(
  GitAuth,
  GitAuth.of({
    token: () => Effect.succeed(Option.none()),
    coAuthor: () => Effect.succeed(Option.some(bot)),
  }),
);

/** A {@link GitAuth} with no token but the user's own, for pushes to a fork. */
export const layerUser = Layer.succeed(
  GitAuth,
  GitAuth.of({
    token: ({ asUser }) =>
      Effect.succeed(
        asUser === true ? Option.some(Redacted.make("user")) : Option.none(),
      ),
    coAuthor: () => Effect.succeed(Option.none()),
  }),
);

/** The real Checkouts over `root`'s origins, mirrors and worktrees, on a test clock. */
export const layer = (root: string, options: Options = {}) =>
  checkoutsLayer({
    mirrors: `${root}/mirrors`,
    worktrees: `${root}/worktrees`,
    remote: options.remote ?? `file://${root}/origins/{repo}.git`,
    author: { name: "Upkeep", email: "upkeep@example.test" },
  }).pipe(
    Layer.provide(options.auth ?? layerAmbient),
    Layer.provide(BunServices.layer),
    Layer.provideMerge(
      Layer.effectDiscard(TestClock.setTime(options.now ?? start)),
    ),
    Layer.provideMerge(TestClock.layer()),
  );
