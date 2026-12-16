/**
 * The folders of sessions that move to another machine. On the old machine
 * `pack` reads a Git checkout's commit, the commits on no remote as a bundle,
 * and its uncommitted changes, untracked files included, as a binary patch,
 * through a throwaway index so the real one isn't touched. On the new one
 * `unpack` makes a fresh worktree of the same repository at that commit, on
 * the same branch when it's free there, with those changes in it. A folder
 * that isn't a GitHub checkout carries nothing and is found again by where
 * it sits in the home folder. The old checkout is never changed. `remote`
 * says which repository a folder is, so the dashboard groups sessions by it.
 */
import { Gh } from "@timmo001/effect-gh/cli";
import { Channel } from "@upkeep/api";
import {
  Cause,
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  Predicate,
  Result,
} from "effect";
import { Base64 } from "effect/encoding";
import { ChildProcessSpawner } from "effect/process";
import { run, type RunOptions } from "../Command";
import { reason } from "../Failure";
import { usesMise } from "../jobs/bump";
import * as Names from "../Names";
import * as RunLog from "../RunLog";
import * as Worktrees from "../Worktrees";
import { WorkerFailed } from "./Panes";

const short = (commit: string) => commit.slice(0, 7);

/**
 * A step that failed, as `WorkerFailed`: its own when it already was one,
 * else `what` and why, from the first error in its cause.
 */
const failedAs =
  (what: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchCause((cause) => {
        const own = cause.reasons
          .filter(Cause.isFailReason)
          .map((each) => each.error)
          .find((error) => error instanceof WorkerFailed);

        return Effect.fail(
          own ?? new WorkerFailed({ message: `${what}: ${reason(cause)}` }),
        );
      }),
    );

/** A worktree folder Upkeep named for an agent, which a moved one keeps when it's free. */
const agentFolder = /^upkeep-agent-[a-z0-9-]+$/;

export class Checkouts extends Context.Service<
  Checkouts,
  {
    /** What a move carries of the folder a session works in here. */
    readonly pack: (
      directory: string,
    ) => Effect.Effect<Channel.CheckoutPack, WorkerFailed>;
    /** Land a pack here for the move `move`: the folder the session works in now. */
    readonly unpack: (
      move: string,
      pack: Channel.CheckoutPack,
    ) => Effect.Effect<Channel.Unpacked, WorkerFailed>;
    /** The GitHub repository, `owner/name`, a folder sessions work in is a checkout of, or null. */
    readonly remote: (directory: string) => Effect.Effect<string | null>;
  }
>()("@upkeep/worker/Checkouts") {
  static readonly layer = Layer.effect(
    Checkouts,
    Effect.gen(function* () {
      const context = yield* Effect.context<
        | FileSystem.FileSystem
        | Path.Path
        | ChildProcessSpawner.ChildProcessSpawner
        | RunLog.RunLog
        | Gh
      >();

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const home = yield* Config.String("HOME").pipe(Config.withDefault("/"));

      const git = (args: ReadonlyArray<string>, options: RunOptions) =>
        run("git", args, options);

      const pack = Effect.fn("Checkouts.pack")(
        function* (directory: string) {
          const plain = (): Channel.CheckoutPack => {
            const relative = path.relative(home, directory);

            return Channel.CheckoutPack.cases.Plain.make({
              relative:
                relative.startsWith("..") || path.isAbsolute(relative)
                  ? null
                  : relative,
            });
          };

          const top = yield* git(["rev-parse", "--show-toplevel"], {
            cwd: directory,
            trusted: "",
          }).pipe(Effect.result);

          if (Result.isFailure(top)) return plain();

          const root = top.success.trim();
          const repo = yield* Names.repoAt(root);

          if (repo === undefined) return plain();

          const options = { cwd: root, trusted: "" };
          const head = (yield* git(["rev-parse", "HEAD"], options)).trim();

          const branch = yield* git(
            ["symbolic-ref", "--quiet", "--short", "HEAD"],
            options,
          ).pipe(
            Effect.map((name) => name.trim() || null),
            Effect.orElseSucceed(() => null),
          );

          const scratch = yield* fs.makeTempDirectoryScoped({
            prefix: "upkeep-move-",
          });

          const commits = Number(
            (yield* git(
              ["rev-list", "--count", "HEAD", "--not", "--remotes"],
              options,
            )).trim(),
          );

          const bundleFile = path.join(scratch, "commits.bundle");

          if (commits > 0)
            yield* git(
              [
                "bundle",
                "create",
                "--quiet",
                bundleFile,
                "HEAD",
                "--not",
                "--remotes",
              ],
              options,
            );

          // A throwaway index of everything here, untracked files included,
          // so the patch carries them without touching the real one
          const index = {
            ...options,
            env: { GIT_INDEX_FILE: path.join(scratch, "index") },
          };

          const patchFile = path.join(scratch, "changes.patch");

          yield* git(["read-tree", "HEAD"], index);
          yield* git(["add", "--all"], index);

          const files = (yield* git(
            ["diff", "--cached", "--name-only", "HEAD"],
            index,
          ))
            .split("\n")
            .filter((line) => line.trim() !== "").length;

          if (files > 0)
            yield* git(
              ["diff", "--cached", "--binary", `--output=${patchFile}`, "HEAD"],
              index,
            );

          return Channel.CheckoutPack.cases.Git.make({
            repo,
            subdirectory: path.relative(root, directory),
            folder: path.basename(root),
            branch,
            head,
            commits,
            bundle:
              commits > 0
                ? Base64.encode(yield* fs.readFile(bundleFile))
                : null,
            files,
            patch:
              files > 0 ? Base64.encode(yield* fs.readFile(patchFile)) : null,
          });
        },
        Effect.scoped,
        (effect, directory) =>
          effect.pipe(
            failedAs(`Couldn't read ${directory} to move it`),
            Effect.provideContext(context),
          ),
      );

      /** Where the worktree goes: the old one's agent folder when it's free here, else a new one. */
      const placeOf = Effect.fnUntraced(function* (
        pack: typeof Channel.CheckoutPack.cases.Git.Type,
      ) {
        const fresh = (yield* Worktrees.forAgent("worker", false)).place(
          pack.repo,
        );

        if (!agentFolder.test(pack.folder)) return fresh;

        const kept: Worktrees.Place = { name: pack.folder };

        const taken = yield* Worktrees.placed(pack.repo, kept, (found) =>
          fs.exists(found.directory),
        );

        return taken ? fresh : kept;
      });

      const decode = (what: string, text: string) =>
        Effect.fromResult(Base64.decode(text)).pipe(
          Effect.mapError(
            (error) =>
              new WorkerFailed({
                message: `The move's ${what} isn't base64: ${error.message}`,
              }),
          ),
        );

      /**
       * The branch the worktree gets: the old one's when it's free here, moved
       * up to the commit when it's behind, or none, detached, when it's checked
       * out elsewhere or has gone another way.
       */
      const branchFor = Effect.fnUntraced(function* (
        checkout: string,
        branch: string | null,
        head: string,
      ) {
        if (branch === null) return { branch: null, note: null };

        const options = { cwd: checkout, trusted: "" };

        const exists = yield* git(
          ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
          options,
        ).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );

        if (!exists) return { branch, create: true, note: null };

        const listed = yield* git(["worktree", "list", "--porcelain"], options);

        if (listed.split("\n").includes(`branch refs/heads/${branch}`))
          return {
            branch: null,
            note: `It was on ${branch}, which is checked out in another worktree here, so this one is detached at ${short(head)}.`,
          };

        const behind = yield* git(
          ["merge-base", "--is-ancestor", `refs/heads/${branch}`, head],
          options,
        ).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );

        if (!behind)
          return {
            branch: null,
            note: `It was on ${branch}, which is at another commit here, so this worktree is detached at ${short(head)}.`,
          };

        yield* git(["branch", "--force", branch, head], options);

        return { branch, create: false, note: null };
      });

      const unpackGit = Effect.fnUntraced(function* (
        move: string,
        pack: typeof Channel.CheckoutPack.cases.Git.Type,
      ) {
        const place = yield* placeOf(pack);

        const scratch = yield* fs.makeTempDirectoryScoped({
          prefix: "upkeep-move-",
        });

        const moved = `refs/upkeep/moves/${move.toLowerCase()}`;

        const landed = yield* Worktrees.placed(pack.repo, place, (found) =>
          Effect.gen(function* () {
            const options = { cwd: found.checkout, trusted: "" };

            // So the commits the bundle builds on are here
            yield* git(["fetch", "--quiet", "origin"], options).pipe(
              Effect.catchCause((cause) =>
                RunLog.warn(`Couldn't fetch ${pack.repo}: ${reason(cause)}`),
              ),
            );

            if (pack.bundle !== null) {
              const bundleFile = path.join(scratch, "commits.bundle");

              yield* fs.writeFile(
                bundleFile,
                yield* decode("commits", pack.bundle),
              );

              yield* git(
                [
                  "fetch",
                  "--quiet",
                  "--no-write-fetch-head",
                  bundleFile,
                  `+HEAD:${moved}`,
                ],
                options,
              );
            }

            const present = yield* git(
              ["cat-file", "-e", `${pack.head}^{commit}`],
              options,
            ).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );

            if (!present)
              return yield* new WorkerFailed({
                message: `${short(pack.head)} of ${pack.repo} isn't here or on origin`,
              });

            const chosen = yield* branchFor(
              found.checkout,
              pack.branch,
              pack.head,
            );

            yield* fs.makeDirectory(path.dirname(found.directory), {
              recursive: true,
            });

            yield* git(
              chosen.branch === null
                ? [
                    "worktree",
                    "add",
                    "--quiet",
                    "--detach",
                    found.directory,
                    pack.head,
                  ]
                : "create" in chosen && chosen.create === true
                  ? [
                      "worktree",
                      "add",
                      "--quiet",
                      "-b",
                      chosen.branch,
                      found.directory,
                      pack.head,
                    ]
                  : [
                      "worktree",
                      "add",
                      "--quiet",
                      found.directory,
                      chosen.branch,
                    ],
              options,
            );

            yield* git(["update-ref", "-d", moved], options).pipe(
              Effect.ignore,
            );

            return { directory: found.directory, ...chosen };
          }),
        );

        const options = { cwd: landed.directory, trusted: "" };

        const finish = Effect.gen(function* () {
          if (yield* fs.exists(path.join(landed.directory, ".gitmodules")))
            yield* git(
              ["submodule", "update", "--quiet", "--init", "--recursive"],
              options,
            );

          if (pack.patch !== null) {
            const patchFile = path.join(scratch, "changes.patch");

            yield* fs.writeFile(
              patchFile,
              yield* decode("changes", pack.patch),
            );

            yield* git(
              ["apply", "--binary", "--whitespace=nowarn", patchFile],
              options,
            );
          }

          // The agent's shell runs in OpenCode's service, which would ask
          // before trusting a new worktree's mise config
          if (yield* usesMise(landed.directory))
            yield* run("mise", ["trust"], options);
        });

        // A worktree without the changes would lose them quietly, so it goes
        yield* finish.pipe(
          Effect.tapError(() => Worktrees.remove(landed.directory)),
        );

        return Channel.Unpacked.make({
          directory:
            pack.subdirectory === ""
              ? landed.directory
              : path.join(landed.directory, pack.subdirectory),
          branch: landed.branch,
          note: landed.note,
        });
      });

      const unpack = Effect.fn("Checkouts.unpack")(
        function* (move: string, pack: Channel.CheckoutPack) {
          if (Predicate.isTagged(pack, "Git"))
            return yield* unpackGit(move, pack);

          const kept =
            pack.relative === null ? null : path.join(home, pack.relative);

          if (kept !== null && (yield* fs.exists(kept)))
            return Channel.Unpacked.make({
              directory: kept,
              branch: null,
              note: null,
            });

          return Channel.Unpacked.make({
            directory: home,
            branch: null,
            note:
              kept === null
                ? "Its folder was outside the home folder there, so it works in the home folder here."
                : `${kept} isn't here, so it works in the home folder.`,
          });
        },
        Effect.scoped,
        (effect) =>
          effect.pipe(
            failedAs("Couldn't land the moved checkout"),
            Effect.provideContext(context),
          ),
      );

      /**
       * The GitHub repository a folder is a checkout of, or, for an Upkeep
       * agent's folder of several (`upkeep-agent-<kind>-<id>/<owner>/<name>`)
       * or one owner's folder in it, the one checkout it holds. Null when it's
       * neither, holds several, or isn't here any more.
       */
      const remote = Effect.fn("Checkouts.remote")(
        function* (directory: string) {
          if (
            !(yield* fs
              .exists(directory)
              .pipe(Effect.orElseSucceed(() => false)))
          )
            return null;

          const own = yield* Names.repoAt(directory);

          if (own !== undefined) return own;

          const name = path.basename(directory);
          const parent = path.basename(path.dirname(directory));

          const depth = agentFolder.test(name)
            ? 2
            : agentFolder.test(parent)
              ? 1
              : 0;

          const below = (
            folder: string,
            levels: number,
          ): Effect.Effect<ReadonlyArray<string>> =>
            levels === 0
              ? Effect.succeed([folder])
              : fs.readDirectory(folder).pipe(
                  Effect.orElseSucceed((): ReadonlyArray<string> => []),
                  Effect.flatMap((entries) =>
                    Effect.forEach(entries, (entry) =>
                      below(path.join(folder, entry), levels - 1),
                    ),
                  ),
                  Effect.map((nested) => nested.flat()),
                );

          if (depth === 0) return null;

          const found = new Set(
            (yield* Effect.forEach(
              yield* below(directory, depth),
              Names.repoAt,
              {
                concurrency: 4,
              },
            )).filter(Predicate.isNotUndefined),
          );

          return found.size === 1 ? ([...found][0] ?? null) : null;
        },
        (effect) => effect.pipe(Effect.provideContext(context)),
      );

      return Checkouts.of({ pack, unpack, remote });
    }),
  );
}
