/**
 * Every git checkout the worker makes: one bare clone per repository in a
 * cache, worktrees from it for runs and agents, installing a worktree's tools
 * and packages, committing with the run's trailer, and pushing only on what it
 * read. The trailer is how the server tells Upkeep's own pushes from anyone
 * else's, so they don't queue `watch`, `sync` or branch drift again.
 *
 * All git work on one mirror runs one at a time (one worker process per
 * machine); different repositories run in parallel. A worktree is removed
 * when its scope closes unless it was kept, and a sweep at start and every
 * six hours removes what a run that died left behind.
 */
import { Instant, RepoSlug, type RunId, Sha } from "@upkeep/api/ids";
import { madeByTrailer } from "@upkeep/api/github/Schema";
import { Output } from "@upkeep/api/steps";
import { OpenCode } from "@upkeep/opencode-client/Client";
import {
  Clock,
  Context,
  Data,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Random,
  Schema,
  type Scope,
  Semaphore,
} from "effect";
import { uncover } from "../agents/run/RunSettings.ts";
import * as LoadedFolders from "../agents/LoadedFolders.ts";
import { RunLog } from "../runtime/RunLog.ts";
import type { CheckoutsConfig } from "./Config.ts";
import { resolve } from "./Config.ts";
import { GitAuth } from "./GitAuth.ts";
import * as Git from "./Git.ts";
import * as Block from "./block.ts";
import { ownFiles } from "./ownFiles.ts";
import * as Paths from "./paths.ts";
import { withFault } from "./faults.ts";
import * as Porcelain from "./porcelain.ts";
import * as Rewrite from "./rewrite.ts";
import * as Sweeping from "./sweep.ts";
import * as Trailer from "./trailer.ts";

export class InstallFailed extends Schema.TaggedError<InstallFailed>()(
  "InstallFailed",
  {
    repo: Schema.String,
    command: Schema.String,
    message: Schema.String,
  },
) {}

/** A commit carrying another run's trailer, which is never rewritten. */
export class ForeignCommit extends Schema.TaggedError<ForeignCommit>()(
  "ForeignCommit",
  {
    repo: Schema.String,
    sha: Schema.String,
    run: Schema.String,
  },
) {}

/** A push that didn't land; never retried here, the step decides. */
export class PushRejected extends Schema.TaggedError<PushRejected>()(
  "PushRejected",
  {
    repo: Schema.String,
    branch: Schema.String,
    reason: Schema.Literals(["moved", "protected", "denied", "other"]),
    message: Schema.String,
  },
) {}

export class NotKept extends Schema.TaggedError<NotKept>()("NotKept", {
  path: Schema.String,
}) {}

/** A ref, branch, name or run id that git or a shell would take for something else. */
export class InvalidInput extends Schema.TaggedError<InvalidInput>()(
  "InvalidInput",
  { message: Schema.String },
) {}

export const WouldPush = Schema.TaggedStruct("WouldPush", {
  title: Schema.String,
  summary: Schema.String,
});

export type WouldPush = typeof WouldPush.Type;

export type Pushed = typeof Output.cases.Push.Type;

export interface WorktreeInput {
  readonly repo: RepoSlug;
  /** A branch, `refs/pull/<n>/head` or a SHA; the remote's default branch when absent. */
  readonly ref?: string;
  readonly name: string;
  readonly run?: RunId;
  /**
   * Why its code runs outside the block until an agent is in it. Kept only for
   * a commit on the default branch; inside without it (`block.ts`).
   */
  readonly outside?: Block.Outside;
}

export interface Worktree {
  readonly repo: RepoSlug;
  readonly path: string;
  /** Where it started. */
  readonly base: Sha;
  readonly ref: string;
  /** The branch `ref` named, and its tip on the remote then. */
  readonly branch?: string;
  readonly remoteTip?: Sha;
}

export interface CommitInfo {
  readonly sha: Sha;
  readonly subject: string;
  /** The whole message as Git has it. */
  readonly message: string;
  readonly run?: string;
}

export interface CommitInput {
  readonly message: string;
  readonly run: RunId;
  readonly paths?: ReadonlyArray<string>;
}

/**
 * Whose a push is, which settles the co-author, the App's bot, on the commits
 * this run or its agent wrote. Anyone else's keep what they had, though a
 * rebase writes them again. `since` names what was there before the run wrote
 * anything, such as the pull request's head or a layer's old tip; what's on
 * origin always counts.
 *
 * - `Automatic`, pushed without the user's approval: the bot is credited.
 * - `Approved` by the user: the bot comes off.
 * - `Rewrite`, a rebase or restack alone: every commit keeps what it had.
 */
export type Whose = Data.TaggedEnum<{
  Automatic: { readonly since: ReadonlyArray<string> };
  Approved: { readonly since: ReadonlyArray<string> };
  Rewrite: {};
}>;

export const Whose = Data.taggedEnum<Whose>();

/** Whose a push landing an answered item is: an agent's own answer isn't the user's approval. */
export const whoseAnswered = (
  answer: { readonly decidedBy?: object | undefined } | undefined,
  since: ReadonlyArray<string>,
) =>
  answer?.decidedBy === undefined
    ? Whose.Approved({ since })
    : Whose.Automatic({ since });

export interface PushInput {
  readonly branch: string;
  readonly whose: Whose;
  /** The repository to push to, when it isn't the worktree's own: the user's fork a pull request's branch is on. */
  readonly target?: RepoSlug;
  readonly run: RunId;
  /** Push nothing and say what would go. */
  readonly hold: boolean;
  /** With `hold`, a tip the remote is already at, whose commits wouldn't go. */
  readonly expected?: Sha;
  /**
   * Only for a rebase: a non-fast-forward is allowed, but only over the tip
   * that was read. Git's `--force` would drop the lease, so it isn't passed.
   */
  readonly force?: boolean;
  /**
   * Which commits get the run's trailer before the push: all the worktree's
   * unpublished ones (the default), only the head, which is the one the
   * server reads to tell its own push from anyone else's, or none, for a
   * change already shown for approval, whose tip was checked, so what lands
   * is the very commit he saw. `whose` can still change one.
   */
  readonly stamp?: "all" | "head" | "none";
}

export interface PushMove {
  readonly worktree: Worktree;
  readonly branch: string;
  /** As {@link PushInput.target}. */
  readonly target?: RepoSlug;
  /**
   * The branch's tip on the remote as read, or absent for a branch that must
   * not exist yet. Commits it already has are never stamped, and a push to
   * another `target` must keep them.
   */
  readonly expected?: Sha;
}

export interface Swept {
  readonly worktrees: number;
  readonly mirrors: number;
}

type Failure = Git.GitFailed | InvalidInput;

type PushFailure = Failure | ForeignCommit | PushRejected;

export interface Interface {
  /** The repository's bare clone, made or fetched. */
  readonly mirror: (repo: RepoSlug) => Effect.Effect<string, Failure>;
  /** Fetches one more ref, such as `refs/pull/<n>/head`, and returns its commit. */
  readonly fetchRef: (
    repo: RepoSlug,
    ref: string,
  ) => Effect.Effect<Sha, Failure>;
  /** A detached worktree, removed when the scope closes unless kept. */
  readonly worktree: (
    input: WorktreeInput,
  ) => Effect.Effect<Worktree, Failure, Scope.Scope>;
  /** Lets the worktree outlive its scope until `until` or `release`. */
  readonly keep: (
    worktree: Worktree,
    until: DateTime.Utc,
  ) => Effect.Effect<void>;
  readonly release: (worktree: Worktree) => Effect.Effect<void>;
  /** Finds a kept worktree again by its path. */
  readonly open: (path: string) => Effect.Effect<Worktree, NotKept>;
  readonly install: (worktree: Worktree) => Effect.Effect<void, InstallFailed>;
  /**
   * Checks out every submodule of a worktree at its recorded commit, nested
   * ones too. One that can't be is warned about and passed over. `install`
   * does this first.
   */
  readonly checkoutSubmodules: (worktree: Worktree) => Effect.Effect<void>;
  /**
   * Checks out every submodule of a worktree at its recorded commit, nested
   * ones too, each with its own repository's token, then moves those named in
   * `moves` to their new commit and stages the pointer. Nothing is pushed to a
   * submodule's repository, and a failure leaves none checked out.
   */
  readonly submodules: (
    worktree: Worktree,
    moves: ReadonlyMap<string, string>,
  ) => Effect.Effect<void, Git.GitFailed>;
  /** Commits with the run's trailer; nothing staged gives none. */
  readonly commit: (
    worktree: Worktree,
    input: CommitInput,
  ) => Effect.Effect<Option.Option<Sha>, Failure>;
  /** The commits since the worktree started, oldest first. */
  readonly commits: (
    worktree: Worktree,
  ) => Effect.Effect<ReadonlyArray<CommitInfo>, Failure>;
  /**
   * The tracked files with changes no commit has, staged ones included, and
   * an unfinished merge: what a push of the worktree would leave behind.
   */
  readonly uncommitted: (
    worktree: Worktree,
  ) => Effect.Effect<ReadonlyArray<string>, Failure>;
  /** The environment naming who the commits written here are by. */
  readonly authorEnv: Readonly<Record<string, string>>;
  readonly push: (
    worktree: Worktree,
    input: PushInput,
  ) => Effect.Effect<Pushed | WouldPush, PushFailure>;
  /** One atomic push of several branches of one repository, each leased on its own expected tip. */
  readonly pushMany: (
    run: RunId,
    moves: ReadonlyArray<PushMove>,
    whose: Whose,
  ) => Effect.Effect<ReadonlyArray<Pushed>, PushFailure>;
  readonly sweep: () => Effect.Effect<Swept>;
}

export class Checkouts extends Context.Service<Checkouts, Interface>()(
  "@upkeep/worker/checkouts/Checkouts",
) {}

/** How a change left uncommitted in a worktree is said, naming what {@link Interface.uncommitted} found. */
export const leftUncommitted = (files: ReadonlyArray<string>) =>
  `Changes were left uncommitted:\n${files.map((file) => `- ${file}`).join("\n")}`;

const Stored = Schema.Struct({
  repo: RepoSlug,
  base: Sha,
  ref: Schema.String,
  branch: Schema.optionalKey(Schema.String),
  remoteTip: Schema.optionalKey(Sha),
  created: Schema.Number,
  run: Schema.optionalKey(Schema.String),
});

const Keep = Schema.Struct({
  until: Instant,
  run: Schema.optionalKey(Schema.String),
});

const storedJson = Schema.fromJsonString(Stored);
const keepJson = Schema.fromJsonString(Keep);
const decodeSha = Schema.decodeUnknownSync(Sha);

const storedFile = "upkeep-worktree.json";
const keepFile = "upkeep-keep.json";
const usedFile = "upkeep-used";

/** Names git would take for an option or a path out of the repository. */
const nameOk = (name: string) =>
  /^[A-Za-z0-9._/+-]+$/.test(name) &&
  !name.includes("..") &&
  !name.includes("//") &&
  !name.startsWith("-") &&
  !name.startsWith("/") &&
  !name.endsWith("/") &&
  !name.endsWith(".lock");

const lockfiles: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["bun.lock", ["bun", "install", "--frozen-lockfile"]],
  ["bun.lockb", ["bun", "install", "--frozen-lockfile"]],
  ["pnpm-lock.yaml", ["pnpm", "install", "--frozen-lockfile"]],
  ["package-lock.json", ["npm", "ci"]],
  ["yarn.lock", ["yarn", "install", "--immutable"]],
];

const pullRef = /^refs\/pull\/\d+\/head$/;
const fullSha = /^[0-9a-f]{40}$/;

const githubUrl =
  /^(?:https:\/\/(?:[^/@]*@)?github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/;

const isRepo = Schema.is(RepoSlug);

export const make = (config: CheckoutsConfig) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const auth = yield* GitAuth;
    const git = yield* Git.make;
    const cfg = yield* resolve(config).pipe(Effect.orDie);
    const opencode = yield* Effect.serviceOption(OpenCode);

    // Before a worktree goes from disk, OpenCode lets go of it
    const unload = (target: string) =>
      Option.match(opencode, {
        onNone: () => Effect.void,
        onSome: (oc) => LoadedFolders.beforeDelete(oc, target),
      });

    const locks = new Map<string, Semaphore.Semaphore>();
    const held = new Map<string, Worktree>();
    const pushed = new Map<string, Sha>();

    const lockOf = (mirror: string) => {
      const known = locks.get(mirror);

      if (known !== undefined) return known;

      const made = Semaphore.makeUnsafe(1);

      locks.set(mirror, made);

      return made;
    };

    const locked = <A, E, R>(repo: RepoSlug, effect: Effect.Effect<A, E, R>) =>
      lockOf(Paths.mirror(cfg.mirrors, repo)).withPermit(effect);

    const tokenFor = (repo: RepoSlug, use: "read" | "push") =>
      auth.token({ repo, use }).pipe(Effect.map(Option.getOrUndefined));

    const options = (
      cwd: string | undefined,
      token?: Parameters<typeof Git.authEnv>[0],
      env?: Readonly<Record<string, string>>,
    ): Git.Options => ({
      ...(cwd !== undefined && { cwd }),
      ...(token !== undefined && { token }),
      ...(env !== undefined && { env }),
    });

    const authorEnv: Readonly<Record<string, string>> =
      cfg.author === undefined
        ? {}
        : {
            GIT_AUTHOR_NAME: cfg.author.name,
            GIT_AUTHOR_EMAIL: cfg.author.email,
            GIT_COMMITTER_NAME: cfg.author.name,
            GIT_COMMITTER_EMAIL: cfg.author.email,
          };

    const exists = (target: string) => fs.exists(target).pipe(Effect.orDie);

    /**
     * An interrupted git leaves `*.lock` files that make every later fetch
     * fail. Called under the repository's lock, so none can be in use: a
     * worktree's own locks live under `worktrees/` and are left alone.
     */
    const clearLocks = Effect.fnUntraced(function* (directory: string) {
      const found = (names: ReadonlyArray<string>, under: string) =>
        names.flatMap((name) =>
          name.endsWith(".lock") ? [`${under}/${name}`] : [],
        );

      const top = yield* fs.readDirectory(directory).pipe(
        Effect.map((names) => found(names, directory)),
        Effect.orElseSucceed(() => []),
      );

      const nested = yield* fs
        .readDirectory(`${directory}/refs`, { recursive: true })
        .pipe(
          Effect.map((names) => found(names, `${directory}/refs`)),
          Effect.orElseSucceed(() => []),
        );

      yield* Effect.forEach(
        [...top, ...nested],
        (lock) =>
          fs.remove(lock, { force: true }).pipe(Effect.orElseSucceed(() => {})),
        { discard: true },
      );
    });

    /**
     * Whether `directory` is a mirror to fetch into. One that git no longer
     * reads as a repository, with no worktree on it, is removed so the clone
     * path rebuilds it.
     */
    const usable = Effect.fnUntraced(function* (directory: string) {
      if (!(yield* exists(directory))) return false;

      const checked = yield* git.attempt(
        ["--git-dir", directory, "rev-parse", "--git-dir"],
        // In the mirror, not wherever the worker was started
        options(directory),
      );

      if (checked.exitCode === 0) return true;

      const attached = yield* fs
        .readDirectory(`${directory}/worktrees`)
        .pipe(Effect.orElseSucceed(() => []));

      if (attached.length > 0) return true;

      yield* Effect.logWarning(`Removing the broken mirror ${directory}`);
      yield* fs
        .remove(directory, { recursive: true, force: true })
        .pipe(Effect.orDie);

      return false;
    });

    // Git's own auto maintenance, detached after a fetch, prunes a worktree
    // that `worktree add` is still making; Upkeep prunes its worktrees itself.
    // Every fetch moves `origin/HEAD` with the default branch, not only the
    // first, or a renamed default would go on being pushed to
    const configure = Effect.fnUntraced(function* (directory: string) {
      yield* git.run(
        ["config", "maintenance.worktree-prune.auto", "0"],
        options(directory),
      );
      yield* git.run(
        ["config", "remote.origin.followRemoteHEAD", "always"],
        options(directory),
      );
    });

    const ensure = Effect.fnUntraced(function* (repo: RepoSlug) {
      const directory = Paths.mirror(cfg.mirrors, repo);
      const token = yield* tokenFor(repo, "read");
      const remote = cfg.remote.replaceAll("{repo}", repo);

      if (yield* usable(directory)) {
        yield* clearLocks(directory);
        yield* configure(directory);
        yield* git.run(
          ["fetch", "--prune", "--quiet", "origin"],
          options(directory, token),
        );
      } else {
        const partial = `${directory}.partial`;

        yield* fs
          .remove(partial, { recursive: true, force: true })
          .pipe(Effect.orDie);
        yield* fs
          .makeDirectory(path.dirname(directory), { recursive: true })
          .pipe(Effect.orDie);
        yield* git.run(
          ["clone", "--quiet", "--bare", remote, partial],
          options(undefined, token),
        );
        yield* git.run(
          [
            "config",
            "remote.origin.fetch",
            "+refs/heads/*:refs/remotes/origin/*",
          ],
          options(partial),
        );
        yield* configure(partial);
        yield* git.run(
          ["fetch", "--prune", "--quiet", "origin"],
          options(partial, token),
        );
        yield* fs.rename(partial, directory).pipe(Effect.orDie);
      }

      yield* fs
        .writeFileString(
          `${directory}/${usedFile}`,
          String(yield* Clock.currentTimeMillis),
        )
        .pipe(Effect.orDie);

      return directory;
    });

    const fetchRefIn = Effect.fnUntraced(function* (
      repo: RepoSlug,
      directory: string,
      ref: string,
    ) {
      const token = yield* tokenFor(repo, "read");
      const into = `refs/upkeep/${ref.replace(/^refs\//, "")}`;

      yield* git.run(
        ["fetch", "--quiet", "origin", `+${ref}:${into}`],
        options(directory, token),
      );

      return decodeSha(
        (yield* git.run(
          ["rev-parse", "--verify", `${into}^{commit}`],
          options(directory),
        )).trim(),
      );
    });

    const resolveRef = Effect.fnUntraced(function* (
      repo: RepoSlug,
      directory: string,
      ref: string | undefined,
    ) {
      const rev = (name: string) =>
        git
          .run(
            ["rev-parse", "--verify", `${name}^{commit}`],
            options(directory),
          )
          .pipe(Effect.map((out) => decodeSha(out.trim())));

      if (ref !== undefined && pullRef.test(ref))
        return { base: yield* fetchRefIn(repo, directory, ref), ref } as const;

      if (ref !== undefined && fullSha.test(ref)) {
        const have = () =>
          git.attempt(
            ["cat-file", "-e", `${ref}^{commit}`],
            options(directory),
          );

        if ((yield* have()).exitCode !== 0) {
          yield* git.attempt(
            ["fetch", "--quiet", "origin", ref],
            options(directory, yield* tokenFor(repo, "read")),
          );
        }

        return { base: yield* rev(ref), ref } as const;
      }

      const branch =
        ref === undefined
          ? (yield* git.run(
              ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
              options(directory),
            ))
              .trim()
              .replace(/^origin\//, "")
          : ref.replace(/^refs\/heads\//, "");

      const base = yield* rev(`refs/remotes/origin/${branch}`);

      return { base, ref: branch, branch, remoteTip: base } as const;
    });

    const adminOf = (target: string) =>
      fs.readFileString(`${target}/.git`).pipe(
        Effect.map((text) => text.replace(/^gitdir:\s*/, "").trim()),
        Effect.option,
      );

    const removeIn = Effect.fnUntraced(function* (
      directory: string,
      target: string,
    ) {
      yield* unload(target);
      // A run that failed or was stopped can leave a dev server running there
      yield* Block.endLeftovers([target]).pipe(
        Effect.catch((error) => Effect.logWarning(error.message)),
      );
      Block.agentEntered(target);

      yield* uncover(target);

      const removed = yield* git.attempt(
        ["worktree", "remove", "--force", target],
        options(directory),
      );

      if (removed.exitCode !== 0)
        yield* fs
          .remove(target, { recursive: true, force: true })
          .pipe(Effect.orDie);

      yield* git.attempt(["worktree", "prune"], options(directory));
    });

    const readStored = (target: string) =>
      Effect.gen(function* () {
        const admin = yield* adminOf(target);

        if (Option.isNone(admin)) return Option.none();

        const text = yield* fs
          .readFileString(`${admin.value}/${storedFile}`)
          .pipe(Effect.option);

        if (Option.isNone(text)) return Option.none();

        return yield* Schema.decodeUnknownEffect(storedJson)(text.value).pipe(
          Effect.option,
        );
      });

    const readKeep = (target: string) =>
      Effect.gen(function* () {
        const admin = yield* adminOf(target);

        if (Option.isNone(admin)) return Option.none();

        const text = yield* fs
          .readFileString(`${admin.value}/${keepFile}`)
          .pipe(Effect.option);

        if (Option.isNone(text)) return Option.none();

        return yield* Schema.decodeUnknownEffect(keepJson)(text.value).pipe(
          Effect.option,
        );
      });

    const close = (worktree: Worktree) =>
      Effect.gen(function* () {
        held.delete(worktree.path);

        if (Option.isSome(yield* readKeep(worktree.path))) return;

        yield* locked(
          worktree.repo,
          removeIn(Paths.mirror(cfg.mirrors, worktree.repo), worktree.path),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Couldn't remove the worktree ${worktree.path}`,
            cause,
          ),
        ),
      );

    const mirror = Effect.fn("Checkouts.mirror")(function* (repo: RepoSlug) {
      return yield* locked(repo, ensure(repo));
    });

    const fetchRef = Effect.fn("Checkouts.fetchRef")(function* (
      repo: RepoSlug,
      ref: string,
    ) {
      if (!nameOk(ref))
        return yield* new InvalidInput({ message: `Not a ref: ${ref}` });

      return yield* locked(
        repo,
        Effect.gen(function* () {
          const directory = yield* ensure(repo);

          return yield* fetchRefIn(repo, directory, ref);
        }),
      );
    });

    const worktree = Effect.fn("Checkouts.worktree")(function* (
      input: WorktreeInput,
    ) {
      if (input.ref !== undefined && !nameOk(input.ref))
        return yield* new InvalidInput({ message: `Not a ref: ${input.ref}` });

      if (input.run !== undefined && !Trailer.isSafe(input.run))
        return yield* new InvalidInput({
          message: `Not a usable run id: ${input.run}`,
        });

      const resolved = yield* locked(
        input.repo,
        Effect.gen(function* () {
          const directory = yield* ensure(input.repo);

          return yield* resolveRef(input.repo, directory, input.ref);
        }),
      );

      return yield* Effect.acquireRelease(
        locked(
          input.repo,
          Effect.gen(function* () {
            const directory = Paths.mirror(cfg.mirrors, input.repo);
            let target = "";

            for (let tries = 0; tries < 16; tries += 1) {
              const id = (yield* Random.nextIntBetween(0, 0xfffffffe))
                .toString(16)
                .padStart(8, "0");

              target = Paths.worktree(
                cfg.worktrees,
                input.repo,
                input.name,
                id,
              );

              if (!(yield* exists(target)) && !held.has(target)) break;
            }

            yield* fs
              .makeDirectory(path.dirname(target), { recursive: true })
              .pipe(Effect.orDie);
            yield* git.run(
              ["worktree", "add", "--quiet", "--detach", target, resolved.base],
              options(directory),
            );

            const made: Worktree = {
              repo: input.repo,
              path: target,
              base: resolved.base,
              ref: resolved.ref,
              ...("branch" in resolved && {
                branch: resolved.branch,
                remoteTip: resolved.remoteTip,
              }),
            };

            const admin = yield* adminOf(target);

            // A branch that isn't on the default one could hold anyone's code
            const onDefault =
              input.outside !== undefined &&
              (yield* git.attempt(
                [
                  "merge-base",
                  "--is-ancestor",
                  resolved.base,
                  "refs/remotes/origin/HEAD",
                ],
                options(directory),
              )).exitCode === 0;

            if (onDefault && input.outside !== undefined)
              Block.markClean(target, input.outside);
            else Block.agentEntered(target);

            if (Option.isSome(admin))
              yield* fs
                .writeFileString(
                  `${admin.value}/${storedFile}`,
                  Schema.encodeSync(storedJson)({
                    repo: made.repo,
                    base: made.base,
                    ref: made.ref,
                    ...(made.branch !== undefined && { branch: made.branch }),
                    ...(made.remoteTip !== undefined && {
                      remoteTip: made.remoteTip,
                    }),
                    created: yield* Clock.currentTimeMillis,
                    ...(input.run !== undefined && { run: input.run }),
                  }),
                )
                .pipe(Effect.orDie);

            held.set(target, made);

            return made;
          }),
        ),
        close,
      );
    });

    const keep = Effect.fn("Checkouts.keep")(function* (
      target: Worktree,
      until: DateTime.Utc,
    ) {
      const admin = yield* adminOf(target.path);
      const stored = yield* readStored(target.path);

      if (Option.isNone(admin))
        return yield* Effect.die(`No worktree at ${target.path}`);

      const run = Option.flatMap(stored, (each) =>
        Option.fromUndefinedOr(each.run),
      );

      yield* fs
        .writeFileString(
          `${admin.value}/${keepFile}`,
          Schema.encodeSync(keepJson)({
            until,
            ...(Option.isSome(run) && { run: run.value }),
          }),
        )
        .pipe(Effect.orDie);
    });

    const release = Effect.fn("Checkouts.release")(function* (
      target: Worktree,
    ) {
      const admin = yield* adminOf(target.path);

      if (Option.isSome(admin))
        yield* fs
          .remove(`${admin.value}/${keepFile}`, { force: true })
          .pipe(Effect.orDie);

      if (!held.has(target.path))
        yield* locked(
          target.repo,
          removeIn(Paths.mirror(cfg.mirrors, target.repo), target.path),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `Couldn't remove the worktree ${target.path}`,
              cause,
            ),
          ),
        );
    });

    const open = Effect.fn("Checkouts.open")(function* (target: string) {
      if (!Paths.isWithin(cfg.worktrees, target))
        return yield* new NotKept({ path: target });

      const kept = yield* readKeep(target);
      const stored = yield* readStored(target);

      if (Option.isNone(kept) || Option.isNone(stored))
        return yield* new NotKept({ path: target });

      return {
        repo: stored.value.repo,
        path: target,
        base: stored.value.base,
        ref: stored.value.ref,
        ...(stored.value.branch !== undefined && {
          branch: stored.value.branch,
        }),
        ...(stored.value.remoteTip !== undefined && {
          remoteTip: stored.value.remoteTip,
        }),
      } satisfies Worktree;
    });

    const install = Effect.fn("Checkouts.install")(function* (
      target: Worktree,
    ) {
      // Before the pass over linked files, which a process still writing fails
      yield* Block.endLeftovers([target.path]).pipe(
        Effect.mapError(
          (error) =>
            new InstallFailed({
              repo: target.repo,
              command: "end what a run left running",
              message: error.message,
            }),
        ),
      );
      yield* checkoutSubmodules(target);

      const has = (name: string) => exists(`${target.path}/${name}`);
      const mise = (yield* has("mise.toml")) || (yield* has(".mise.toml"));

      const env = {
        MISE_TRUSTED_CONFIG_PATHS: cfg.worktrees,
        MISE_YES: "1",
        CI: "1",
      };

      const step = Effect.fnUntraced(function* (
        command: string,
        args: ReadonlyArray<string>,
      ) {
        const label = [command, ...args].join(" ");

        const out = yield* git
          .code(command, args, { cwd: target.path, env })
          .pipe(
            Effect.mapError(
              (error) =>
                new InstallFailed({
                  repo: target.repo,
                  command: label,
                  message: error.message,
                }),
            ),
          );

        if (out.exitCode !== 0)
          return yield* new InstallFailed({
            repo: target.repo,
            command: label,
            message: withFault(
              `${out.stdout}\n${out.stderr}`,
              (out.stderr.trim() || out.stdout.trim()).slice(-1000),
            ),
          });
      });

      if (mise) yield* step("mise", ["install"]);

      for (const [file, command] of lockfiles) {
        if (!(yield* has(file))) continue;

        const [program = "", ...rest] = command;

        if (mise) yield* step("mise", ["exec", "--", program, ...rest]);
        else yield* step(program, rest);

        break;
      }

      yield* ownFiles(target.path).pipe(
        Effect.mapError(
          (error) =>
            new InstallFailed({
              repo: target.repo,
              command: "copy the files an install linked",
              message: error.message,
            }),
        ),
      );
    });

    /** The read token for the repository a submodule's URL names, when it's on GitHub. */
    const submoduleToken = Effect.fnUntraced(function* (
      directory: string,
      key: string,
    ) {
      const url = (yield* git.run(
        ["config", "--get", key],
        options(directory),
      )).trim();

      const slug = githubUrl.exec(url)?.[1];

      return isRepo(slug) ? yield* tokenFor(slug, "read") : undefined;
    });

    const gitlinksIn = (directory: string) =>
      git
        .run(["ls-files", "--stage", "-z"], options(directory))
        .pipe(Effect.map(Git.gitlinksOf));

    const empty = Effect.fnUntraced(function* (root: string, folder: string) {
      // The path comes from the index: a symlink on the way could lead out of the worktree
      const own = `${yield* fs.realPath(root)}${folder.slice(root.length)}`;

      if ((yield* fs.realPath(folder)) !== own) return;

      for (const entry of yield* fs.readDirectory(folder))
        yield* fs.remove(`${folder}/${entry}`, {
          recursive: true,
          force: true,
        });
    });

    /**
     * Checks out each submodule of `directory` at the commit its index records,
     * then theirs. With `missed`, one that fails is emptied and handed to it,
     * and the rest are still checked out.
     */
    const checkoutIn = (
      directory: string,
      missed?: (path: string, error: Git.GitFailed) => Effect.Effect<void>,
      root = directory,
    ): Effect.Effect<void, Git.GitFailed> =>
      Effect.gen(function* () {
        const links = yield* gitlinksIn(directory);

        if (links.size === 0) return;

        const listed = yield* git.attempt(
          [
            "config",
            "--file",
            ".gitmodules",
            "--null",
            "--get-regexp",
            "^submodule\\..*\\.path$",
          ],
          options(directory),
        );

        const keys = new Map(
          listed.stdout.split("\0").map((entry) => {
            const [key = "", folder = ""] = entry.split("\n");

            return [folder, key.replace(/path$/, "url")] as const;
          }),
        );

        for (const folder of links.keys()) {
          const checkout = Effect.gen(function* () {
            const key = keys.get(folder);

            if (key === undefined)
              return yield* new Git.GitFailed({
                command: "git submodule update",
                exitCode: 1,
                message: `.gitmodules has no entry for the submodule ${folder}`,
              });

            // `sync` follows a moved URL, but only for a submodule `init` has noted
            for (const action of ["init", "sync"])
              yield* git.run(
                ["submodule", "--quiet", action, "--", folder],
                options(directory),
              );

            // One commit of history, as CI's checkout takes: a submodule can be large
            yield* git.run(
              [
                "submodule",
                "--quiet",
                "update",
                "--checkout",
                "--force",
                "--depth=1",
                "--",
                folder,
              ],
              options(directory, yield* submoduleToken(directory, key)),
            );
            yield* checkoutIn(`${directory}/${folder}`, missed, root);
          });

          yield* missed === undefined
            ? checkout
            : checkout.pipe(
                Effect.catchTag("GitFailed", (error) =>
                  git
                    // Empty, so a later `add -A` can't stage the commit it was left at
                    .attempt(
                      [
                        "submodule",
                        "--quiet",
                        "deinit",
                        "--force",
                        "--",
                        folder,
                      ],
                      options(directory),
                    )
                    .pipe(
                      // Without a `.gitmodules` entry it leaves the folder as it was and exits 0
                      Effect.andThen(empty(root, `${directory}/${folder}`)),
                      Effect.catchTag("PlatformError", (failed) =>
                        Effect.logWarning(
                          `couldn't empty ${directory}/${folder}: ${failed.message}`,
                        ),
                      ),
                      Effect.andThen(missed(`${directory}/${folder}`, error)),
                    ),
                ),
              );
        }
      });

    const checkoutSubmodules = Effect.fn("Checkouts.checkoutSubmodules")(
      function* (target: Worktree) {
        const warn = (what: string, error: Git.GitFailed) =>
          Effect.logWarning(
            `${target.repo}: couldn't check out ${what}: ${error.message.replace(/\s+/g, " ").trim()}`,
          );

        yield* Effect.gen(function* () {
          if ((yield* gitlinksIn(target.path)).size === 0) return;

          // Under the lock: the submodules' URLs are noted in the mirror's config
          yield* locked(
            target.repo,
            checkoutIn(target.path, (path, error) =>
              warn(
                `the submodule ${path.slice(target.path.length + 1)}`,
                error,
              ),
            ),
          );
        }).pipe(
          Effect.catchTag("GitFailed", (error) =>
            warn("its submodules", error),
          ),
        );
      },
    );

    const submodules = Effect.fn("Checkouts.submodules")(function* (
      target: Worktree,
      moves: ReadonlyMap<string, string>,
    ) {
      const move = Effect.gen(function* () {
        yield* checkoutIn(target.path);

        const links = yield* gitlinksIn(target.path);

        for (const [folder, commit] of moves) {
          // Anywhere else, the commands below would move the repository itself
          if (!links.has(folder))
            return yield* new Git.GitFailed({
              command: "git submodule update",
              exitCode: 1,
              message: `${folder} isn't a submodule`,
            });

          const inside = `${target.path}/${folder}`;
          const token = yield* submoduleToken(inside, "remote.origin.url");

          yield* git.run(
            ["fetch", "--quiet", "--depth=1", "origin", commit],
            options(inside, token),
          );
          yield* git.run(
            ["checkout", "--quiet", "--force", "--detach", commit],
            options(inside),
          );
          yield* checkoutIn(inside);
          yield* git.run(
            ["update-index", "--cacheinfo", `160000,${commit},${folder}`],
            options(target.path),
          );
        }
      });

      // Under the lock: the submodules' URLs are noted in the mirror's config
      yield* locked(
        target.repo,
        move.pipe(
          Effect.onError(() =>
            git
              .attempt(
                ["submodule", "--quiet", "deinit", "--all", "--force"],
                options(target.path),
              )
              .pipe(Effect.ignore),
          ),
        ),
      );
    });

    const listIn = Effect.fnUntraced(function* (
      cwd: string,
      range: ReadonlyArray<string>,
    ) {
      // NUL ends each field, the one byte a message can't hold
      const out = yield* git.run(
        [
          "log",
          "--reverse",
          "--topo-order",
          "-z",
          "--format=%H%x00%s%x00%B",
          ...range,
        ],
        options(cwd),
      );

      const fields = out.split("\0");

      return Array.from(
        { length: Math.floor(fields.length / 3) },
        (_, at): CommitInfo => {
          const [sha = "", subject = "", message = ""] = fields.slice(
            at * 3,
            at * 3 + 3,
          );

          const run = Trailer.runOf(message);

          return {
            sha: decodeSha(sha),
            subject,
            message,
            ...(run !== undefined && { run }),
          };
        },
      );
    });

    const commits = Effect.fn("Checkouts.commits")(function* (
      target: Worktree,
    ) {
      return yield* listIn(target.path, [`${target.base}..HEAD`]);
    });

    const commit = Effect.fn("Checkouts.commit")(function* (
      target: Worktree,
      input: CommitInput,
    ) {
      if (!Trailer.isSafe(input.run))
        return yield* new InvalidInput({
          message: `Not a usable run id: ${input.run}`,
        });

      // What a run left could still change a file after its check
      yield* Block.endLeftovers([target.path]).pipe(
        Effect.mapError(
          (error) =>
            new Git.GitFailed({
              command: "end what a run left running",
              exitCode: -1,
              message: error.message,
            }),
        ),
      );

      const cwd = options(target.path);

      yield* git.stage(input.paths ?? [], cwd);

      const staged = yield* git.attempt(
        ["diff", "--cached", "--quiet", "--ignore-submodules=none"],
        cwd,
      );

      if (staged.exitCode === 0) return Option.none<Sha>();

      if (staged.exitCode !== 1)
        return yield* new Git.GitFailed({
          command: "git diff --cached --quiet",
          exitCode: staged.exitCode,
          message: staged.stderr.trim().slice(-1000),
        });

      yield* git.run(
        ["commit", "--quiet", "-m", Trailer.with(input.message, input.run)],
        options(target.path, undefined, authorEnv),
      );

      return Option.some(
        decodeSha((yield* git.run(["rev-parse", "HEAD"], cwd)).trim()),
      );
    });

    const headOf = (target: Worktree) =>
      git
        .run(["rev-parse", "HEAD"], options(target.path))
        .pipe(Effect.map((out) => decodeSha(out.trim())));

    /** The paths of tracked files with changes no commit has, and an unfinished merge. */
    const uncommitted = Effect.fn("Checkouts.uncommitted")(function* (
      target: Worktree,
    ) {
      const status = yield* git.run(
        [
          "status",
          "--porcelain",
          "-z",
          "--no-renames",
          "--untracked-files=no",
          // A build's writes inside a submodule aren't a change; a moved one still shows
          "--ignore-submodules=dirty",
        ],
        options(target.path),
      );

      const merging = yield* git.attempt(
        ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"],
        options(target.path),
      );

      return [
        ...status
          .split("\0")
          .filter((entry) => entry !== "")
          .map((entry) => entry.slice(3)),
        ...(merging.exitCode === 0 ? ["an unfinished merge"] : []),
      ];
    });

    /** The commits from `from` since the worktree started that the remote doesn't have, as of the last fetch, nor `exclude`. */
    const unpublished = (
      target: Worktree,
      exclude: ReadonlyArray<string> = [],
      from = "HEAD",
    ) =>
      listIn(target.path, [
        from,
        "--not",
        target.base,
        "--remotes=origin",
        ...exclude,
      ]);

    /** Each commit's author as rebase, cherry-pick, amend and `am` keep it: name, address and date. */
    const authorsOf = Effect.fnUntraced(function* (
      cwd: string,
      range: ReadonlyArray<string>,
    ) {
      const out = yield* git.run(
        [
          "log",
          "--no-show-signature",
          "--date=raw",
          "--format=%H%x1f%an%x1f%ae%x1f%ad%x1f%s",
          ...range,
        ],
        options(cwd),
      );

      return out.split("\n").flatMap((line) => {
        const [sha = "", name = "", email = "", date = "", subject = ""] =
          line.split("\x1f");

        return sha === ""
          ? []
          : [
              {
                sha,
                author: `${name}\x1f${email}\x1f${date}`,
                at: Number(date.split(" ")[0]),
                subject,
              },
            ];
      });
    });

    /**
     * Those of `shas` this run or its agent wrote: none that `since` or origin
     * has, and none written again (rebased, picked, amended) from one of
     * theirs. That keeps its author, except when `git commit` finishes a rebase
     * stopped on a conflict, so the subject of a commit `head` left behind
     * counts too.
     */
    const writtenHere = Effect.fnUntraced(function* (
      target: Worktree,
      head: Sha,
      shas: ReadonlyArray<string>,
      since: ReadonlyArray<string>,
    ) {
      if (shas.length === 0) return new Set<string>();

      const mine = yield* authorsOf(target.path, [
        "--no-walk=unsorted",
        ...shas,
      ]);

      // A commit is never committed before it's authored, give or take a clock
      const oldest = Math.min(...mine.map((each) => each.at)) - 86_400;

      const before = new Set(
        (yield* authorsOf(target.path, [
          "--ignore-missing",
          `--max-age=${oldest}`,
          ...since,
          "--remotes=origin",
        ])).map((each) => each.author),
      );

      const replaced = new Set(
        (yield* authorsOf(target.path, [
          "--ignore-missing",
          ...since,
          "--not",
          head,
        ])).map((each) => each.subject),
      );

      return new Set(
        mine
          .filter(
            (each) => !before.has(each.author) && !replaced.has(each.subject),
          )
          .map((each) => each.sha),
      );
    });

    /** The App's bot, saying in the run's log when a push goes without its name. */
    const coAuthorFor = Effect.fnUntraced(function* (run: RunId) {
      const found = yield* auth.coAuthor();

      if (Option.isSome(found)) return found;

      const text =
        "Couldn't read the GitHub App's name, so this push leaves its co-author as it is";

      const runLog = yield* Effect.serviceOption(RunLog);

      yield* Option.match(runLog, {
        onNone: () => Effect.logWarning(text),
        onSome: (log) => log.write(run, "warn", text),
      });

      return found;
    });

    /**
     * Writes each worktree's own unpublished commits as the push takes them,
     * lowest first, and gives back each one's new head, in the order of
     * `moves`. `stamp` says which get the run's trailer: all of them, only the
     * head (never one the remote already has, such as a branch fast-forwarded
     * onto its parent, which is somebody else's) or none. `whose` says whether
     * those this run wrote get or lose the co-author. A worktree stacked on
     * one that changed has its commits written onto the new ones, and a stack
     * stays a stack. Every worktree is read, for another run's commits too,
     * and then written before any HEAD moves, so a failure leaves them all as
     * they were.
     */
    const prepare = Effect.fnUntraced(function* (
      moves: ReadonlyArray<{
        readonly worktree: Worktree;
        readonly expected?: Sha | undefined;
      }>,
      run: RunId,
      stamp: NonNullable<PushInput["stamp"]>,
      whose: Whose,
    ) {
      // What was there before: a commit any of these reaches is never written again just to sign it
      const earlier = [
        ...moves.flatMap((move) => move.expected ?? []),
        ...(Whose.$is("Rewrite")(whose) ? [] : whose.since),
      ];

      const listed = yield* Effect.forEach(moves, (move) =>
        Effect.gen(function* () {
          const target = move.worktree;
          const head = yield* headOf(target);

          const own = yield* unpublished(
            target,
            move.expected === undefined ? [] : [move.expected],
            head,
          );

          if (stamp === "all")
            for (const each of own)
              if (each.run !== undefined && each.run !== run)
                return yield* new ForeignCommit({
                  repo: target.repo,
                  sha: each.sha,
                  run: each.run,
                });

          const shas: ReadonlyArray<string> = own.map((each) => each.sha);

          // The co-author goes by `since`, not by where this worktree started:
          // an agent's starts on commits Shepherd made and hasn't pushed
          const ahead = Whose.$is("Rewrite")(whose)
            ? shas
            : (yield* listIn(target.path, [
                head,
                "--not",
                "--remotes=origin",
                ...(move.expected === undefined ? [] : [move.expected]),
              ])).map((each) => each.sha);

          const count = yield* git.run(
            ["rev-list", "--count", head],
            options(target.path),
          );

          const authored = Whose.$is("Rewrite")(whose)
            ? new Set<string>()
            : yield* writtenHere(target, head, ahead, whose.since);

          const made = yield* listIn(target.path, [
            "--ignore-missing",
            head,
            "--not",
            target.base,
            "--remotes=origin",
            ...earlier,
          ]);

          return {
            target,
            head,
            shas: ahead,
            stamped: new Set(
              stamp === "all"
                ? shas
                : stamp === "head" && shas.length > 0
                  ? [head]
                  : [],
            ),
            authored,
            signable: [...made.map((each) => each.sha), ...authored],
            count: Number(count.trim()),
          };
        }),
      );

      const coAuthor = listed.some(({ authored }) => authored.size > 0)
        ? yield* coAuthorFor(run)
        : Option.none<string>();

      const credit = Whose.$is("Approved")(whose)
        ? Trailer.uncredit
        : Trailer.credit;

      const moved: Rewrite.Moved = new Map();
      const written = new Map<string, { from: Sha; to: Sha }>();
      // Across the worktrees, as a stack's lower layer writes what an upper one lists too
      const sign = new Set(listed.flatMap((each) => each.signable));

      for (const { target, head, shas, stamped, authored } of listed.toSorted(
        (a, b) => a.count - b.count,
      )) {
        const to = yield* Rewrite.rewrite(
          git,
          target.path,
          head,
          shas,
          sign,
          (message, sha) => {
            const marked =
              stamped.has(sha) && Trailer.runOf(message) !== run
                ? Trailer.with(message, run)
                : message;

            return authored.has(sha) && Option.isSome(coAuthor)
              ? credit(marked, coAuthor.value)
              : marked;
          },
          moved,
          authorEnv,
        );

        written.set(target.path, { from: head, to: decodeSha(to) });
      }

      for (const [path, each] of written)
        yield* Rewrite.move(git, path, each.from, each.to);

      return listed.map(
        ({ target, head }) => written.get(target.path)?.to ?? head,
      );
    });

    const rejected = (
      repo: string,
      branch: string,
      refs: ReadonlyArray<Porcelain.RefResult>,
      text: string,
    ) => {
      const failed = refs.find((each) => !each.ok && each.reason !== "atomic");

      const why = Porcelain.failureOf(refs, text);

      return new PushRejected({
        repo,
        branch:
          failed === undefined
            ? branch
            : failed.ref.replace(/^refs\/heads\//, ""),
        ...why,
      });
    };

    /**
     * What a push goes with: to the worktree's own repository, the token git
     * has for it; to any other, such as the user's fork, the user's own login
     * and no other credential, or the push fails. A fork's CI is held for a
     * maintainer's approval when whoever pushed, as the App would be, has
     * nothing merged in the base repository.
     */
    const pushAuth = Effect.fnUntraced(function* (
      repo: RepoSlug,
      destination: RepoSlug,
    ) {
      if (destination === repo) {
        const token = yield* tokenFor(repo, "push");

        return token === undefined ? {} : { token };
      }

      const token = yield* auth.token({
        repo: destination,
        use: "push",
        asUser: true,
      });

      if (Option.isNone(token))
        return yield* new Git.GitFailed({
          command: `git push to ${destination}`,
          exitCode: -1,
          message: `Couldn't read your own GitHub login (gh auth token), the only one a push to ${destination} goes with`,
        });

      return { token: token.value, onlyToken: true };
    });

    /** What git pushes to: the mirror's own remote, or another repository's address. */
    const remoteOf = (repo: RepoSlug, destination: RepoSlug) =>
      destination === repo
        ? "origin"
        : cfg.remote.replaceAll("{repo}", destination);

    const lease = (branch: string, expected: Sha | undefined) =>
      `--force-with-lease=refs/heads/${branch}:${expected ?? ""}`;

    const expectedOf = (target: Worktree, branch: string) =>
      pushed.get(`${target.path}\0${branch}`) ??
      (branch === target.branch ? target.remoteTip : undefined);

    /**
     * What a push added of the run's own, for the record: the oldest commit,
     * and whether there's none, so it only brought a branch up to date by
     * merging or rebasing onto its base. A commit a rebase carried over keeps
     * its author, time and subject. A failure to read it is only less to say.
     */
    const addedBy = (directory: string, run: RunId, sha: Sha, since: Sha) =>
      git
        .attempt(
          [
            "log",
            "--reverse",
            "--left-right",
            `--format=%m%x00%H%x00%P%x00%ae %at %s%x00%(trailers:key=${madeByTrailer},valueonly,separator=%x2C)%x1e`,
            `${since}...${sha}`,
          ],
          options(directory),
        )
        .pipe(
          Effect.map((out) => {
            const commits = out.stdout.split("\x1e").flatMap((each) => {
              const [side, commit, parents, identity, runs] = each
                .trim()
                .split("\0");

              return commit === undefined
                ? []
                : [
                    {
                      old: side === "<",
                      commit,
                      merge: (parents ?? "").includes(" "),
                      identity,
                      own: (runs ?? "").split(",").includes(run),
                    },
                  ];
            });

            const old = commits.filter((each) => each.old);
            const added = commits.filter((each) => !each.old);
            const carried = new Set(old.map((each) => each.identity));
            // An amend rewrites a commit too, but brings nothing else with it
            const moved = added.some((each) => !each.own);

            const own = added.filter(
              (each) =>
                each.own &&
                !each.merge &&
                !(moved && carried.has(each.identity)),
            );

            return {
              first: Option.getOrUndefined(
                Schema.decodeUnknownOption(Sha)(own[0]?.commit),
              ),
              // A rebase that only drops or rewords commits brings nothing in
              updated:
                own.length === 0 &&
                (added.some((each) => each.merge) ||
                  (old.length > 0 &&
                    added.some((each) => !carried.has(each.identity)))),
            };
          }),
          Effect.orElseSucceed(() => ({ first: undefined, updated: false })),
        );

    const landed = (
      repo: RepoSlug,
      branch: string,
      sha: Sha,
      added: { readonly first: Sha | undefined; readonly updated: boolean },
    ) =>
      Output.cases.Push.make({
        repo,
        branch,
        sha,
        ...(added.first !== undefined &&
          added.first !== sha && { first: added.first }),
        ...(added.updated && { updated: true }),
      });

    const push = Effect.fn("Checkouts.push")(function* (
      target: Worktree,
      input: PushInput,
    ) {
      if (!nameOk(input.branch))
        return yield* new InvalidInput({
          message: `Not a branch: ${input.branch}`,
        });

      if (!Trailer.isSafe(input.run))
        return yield* new InvalidInput({
          message: `Not a usable run id: ${input.run}`,
        });

      const destination = input.target ?? target.repo;

      if (input.hold) {
        const own = yield* unpublished(
          target,
          input.expected === undefined ? [] : [input.expected],
        );

        return WouldPush.make({
          title: `Would push ${own.length} commits to ${destination} ${input.branch}`,
          summary: own.map((each) => each.subject).join("\n"),
        });
      }

      const credentials = yield* pushAuth(target.repo, destination);

      return yield* locked(
        target.repo,
        Effect.gen(function* () {
          yield* ensure(target.repo);

          const [sha = yield* headOf(target)] = yield* prepare(
            [{ worktree: target }],
            input.run,
            input.stamp ?? "all",
            input.whose,
          );

          const expected = expectedOf(target, input.branch);

          if (input.force !== true && expected !== undefined) {
            const forward = yield* git.attempt(
              ["merge-base", "--is-ancestor", expected, sha],
              options(target.path),
            );

            if (forward.exitCode !== 0)
              return yield* new PushRejected({
                repo: destination,
                branch: input.branch,
                reason: "moved",
                message: "non-fast-forward",
              });
          }

          const out = yield* git.attempt(
            [
              "push",
              "--porcelain",
              "--atomic",
              "--no-recurse-submodules",
              lease(input.branch, expected),
              remoteOf(target.repo, destination),
              `${sha}:refs/heads/${input.branch}`,
            ],
            { ...options(target.path), ...credentials },
          );

          const refs = Porcelain.parse(out.stdout);

          if (out.exitCode !== 0 || refs.some((each) => !each.ok))
            return yield* rejected(
              destination,
              input.branch,
              refs,
              `${out.stderr}\n${out.stdout}`,
            );

          pushed.set(`${target.path}\0${input.branch}`, sha);

          return landed(
            destination,
            input.branch,
            sha,
            yield* addedBy(
              target.path,
              input.run,
              sha,
              expected ?? target.base,
            ),
          );
        }),
      );
    });

    const pushMany = Effect.fn("Checkouts.pushMany")(function* (
      run: RunId,
      moves: ReadonlyArray<PushMove>,
      whose: Whose,
    ) {
      const first = moves[0];

      if (first === undefined) return [];

      const repo = first.worktree.repo;
      const destination = first.target ?? repo;

      if (!Trailer.isSafe(run))
        return yield* new InvalidInput({
          message: `Not a usable run id: ${run}`,
        });

      for (const move of moves) {
        if (
          move.worktree.repo !== repo ||
          (move.target ?? repo) !== destination
        )
          return yield* new InvalidInput({
            message: "pushMany pushes one repository's branches",
          });

        if (!nameOk(move.branch))
          return yield* new InvalidInput({
            message: `Not a branch: ${move.branch}`,
          });
      }

      const credentials = yield* pushAuth(repo, destination);

      return yield* locked(
        repo,
        Effect.gen(function* () {
          const directory = yield* ensure(repo);

          const heads = yield* prepare(moves, run, "all", whose);

          // Nothing rewrites a fork's branch: what's on it is the user's, so a push there only adds to it
          if (destination !== repo)
            for (const [index, move] of moves.entries()) {
              if (move.expected === undefined) continue;

              const forward = yield* git.attempt(
                [
                  "merge-base",
                  "--is-ancestor",
                  move.expected,
                  `${heads[index]}`,
                ],
                options(directory),
              );

              if (forward.exitCode !== 0)
                return yield* new PushRejected({
                  repo: destination,
                  branch: move.branch,
                  reason: "moved",
                  message: "non-fast-forward",
                });
            }

          const out = yield* git.attempt(
            [
              "push",
              "--porcelain",
              "--atomic",
              "--no-recurse-submodules",
              ...moves.map((move) => lease(move.branch, move.expected)),
              remoteOf(repo, destination),
              ...moves.map(
                (move, index) => `${heads[index]}:refs/heads/${move.branch}`,
              ),
            ],
            { ...options(directory), ...credentials },
          );

          const refs = Porcelain.parse(out.stdout);

          if (out.exitCode !== 0 || refs.some((each) => !each.ok))
            return yield* rejected(
              destination,
              first.branch,
              refs,
              `${out.stderr}\n${out.stdout}`,
            );

          return yield* Effect.forEach(
            moves,
            Effect.fnUntraced(function* (move, index) {
              const sha = heads[index] ?? first.worktree.base;

              pushed.set(`${move.worktree.path}\0${move.branch}`, sha);

              return landed(
                destination,
                move.branch,
                sha,
                yield* addedBy(
                  move.worktree.path,
                  run,
                  sha,
                  move.expected ?? move.worktree.base,
                ),
              );
            }),
          );
        }),
      );
    });

    const numberOf = (text: Option.Option<string>, fallback: number) =>
      Option.match(text, {
        onNone: () => fallback,
        onSome: (each) => {
          const parsed = Number(each.trim());

          return Number.isFinite(parsed) ? parsed : fallback;
        },
      });

    const listMirrors = Effect.gen(function* () {
      if (!(yield* exists(cfg.mirrors))) return [];

      const found: Array<string> = [];

      for (const owner of yield* fs
        .readDirectory(cfg.mirrors)
        .pipe(Effect.orDie)) {
        const within = `${cfg.mirrors}/${owner}`;

        const entries = yield* fs
          .readDirectory(within)
          .pipe(Effect.orElseSucceed((): Array<string> => []));

        for (const entry of entries)
          if (entry.endsWith(".git")) found.push(`${within}/${entry}`);
      }

      return found;
    });

    const worktreesOf = Effect.fnUntraced(function* (directory: string) {
      const out = yield* git.attempt(
        ["worktree", "list", "--porcelain"],
        options(directory),
      );

      return out.stdout.split("\n").flatMap((text) => {
        const target = text.startsWith("worktree ")
          ? text.slice("worktree ".length)
          : undefined;

        return target !== undefined &&
          Paths.isWithin(cfg.worktrees, target) &&
          path.basename(target).startsWith("upkeep-")
          ? [target]
          : [];
      });
    });

    const sweep = Effect.fn("Checkouts.sweep")(function* () {
      const now = yield* Clock.currentTimeMillis;
      const mirrors: Array<Sweeping.ListedMirror> = [];
      const worktrees: Array<Sweeping.ListedWorktree> = [];

      for (const directory of yield* listMirrors) {
        yield* lockOf(directory).withPermit(
          Effect.gen(function* () {
            yield* git.attempt(["worktree", "prune"], options(directory));

            const used = yield* fs
              .readFileString(`${directory}/${usedFile}`)
              .pipe(Effect.option);

            mirrors.push({ path: directory, used: numberOf(used, now) });

            for (const target of yield* worktreesOf(directory)) {
              const stored = yield* readStored(target);
              const kept = yield* readKeep(target);

              worktrees.push({
                path: target,
                mirror: directory,
                created: Option.match(stored, {
                  onNone: () => now,
                  onSome: (each) => each.created,
                }),
                ...(Option.isSome(kept) && {
                  until: DateTime.toEpochMillis(kept.value.until),
                }),
                open: held.has(target),
              });
            }
          }),
        );
      }

      const gone = Sweeping.decide(now, worktrees, mirrors);
      let removedWorktrees = 0;
      let removedMirrors = 0;

      for (const target of gone.worktrees) {
        const owner = worktrees.find((each) => each.path === target);

        if (owner === undefined) continue;

        yield* lockOf(owner.mirror).withPermit(
          Effect.gen(function* () {
            if (held.has(target)) return;

            yield* removeIn(owner.mirror, target);
            removedWorktrees += 1;
          }),
        );
      }

      for (const directory of gone.mirrors)
        yield* lockOf(directory).withPermit(
          Effect.gen(function* () {
            const again = yield* fs
              .readFileString(`${directory}/${usedFile}`)
              .pipe(Effect.option);

            const stale =
              now - numberOf(again, now) > Sweeping.mirrorMaxAge &&
              (yield* worktreesOf(directory)).length === 0;

            if (!stale) return;

            yield* fs
              .remove(directory, { recursive: true, force: true })
              .pipe(Effect.orDie);
            removedMirrors += 1;
          }),
        );

      return { worktrees: removedWorktrees, mirrors: removedMirrors };
    }, Effect.orDie);

    const service = Checkouts.of({
      mirror,
      fetchRef,
      worktree,
      keep,
      release,
      open,
      install,
      submodules,
      checkoutSubmodules,
      commit,
      commits,
      uncommitted,
      authorEnv,
      push,
      pushMany,
      sweep,
    });

    const swept = service
      .sweep()
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Couldn't sweep the checkouts", cause).pipe(
            Effect.as({ worktrees: 0, mirrors: 0 }),
          ),
        ),
      );

    yield* swept;

    yield* Effect.sleep(Sweeping.interval).pipe(
      Effect.andThen(swept),
      Effect.forever,
      Effect.forkScoped,
    );

    return service;
  });

/** Checkouts from a machine's `checkouts` config, with git run on the machine's own platform services. */
export const layer = (config: CheckoutsConfig = {}) =>
  Layer.effect(Checkouts, make(config));
