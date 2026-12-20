/**
 * The folders of sessions that move to another machine. On the old machine
 * `pack` reads a Git checkout's commit, the commits on no remote as a bundle,
 * and its uncommitted changes, untracked files included, as a binary patch,
 * through a throwaway index so the real one isn't touched. On the new one
 * `land` makes a fresh worktree of the same repository, from the mirror the
 * worker keeps, at that commit and on the same branch when it's free there,
 * with those changes in it. A folder that isn't a GitHub checkout carries
 * nothing and is found again where it sits. The old checkout is never changed.
 *
 * A landed worktree is named `moved-<repo>-<id>`, which the checkouts sweep
 * never removes (it only takes `upkeep-*`): a session works in it for as long
 * as it lasts. The id comes from the move and the old folder, so a landing
 * that runs twice finds its worktree again, and one that stopped partway is
 * made again.
 */
import { RepoSlug } from "@upkeep/api/ids";
import { CheckoutPack, MoveStepFailed } from "@upkeep/api/moves/Schema";
import {
  Config,
  Effect,
  FileSystem,
  Hash,
  Path,
  Predicate,
  Schema,
} from "effect";
import { Base64 } from "effect/encoding";
import { Checkouts } from "../checkouts/Checkouts.ts";
import { type CheckoutsConfig, resolve } from "../checkouts/Config.ts";
import * as Git from "../checkouts/Git.ts";
import * as Paths from "../checkouts/paths.ts";
import type { Landing } from "./handoff.ts";
import { repoOfRemote } from "./remote.ts";

type GitPack = Extract<CheckoutPack, { readonly _tag: "Git" }>;

/** Where a folder landed, and the worktree made for it, so a failure later can undo it. */
export interface Landed extends Landing {
  readonly made: { readonly mirror: string; readonly path: string } | undefined;
}

const failed = (what: string) => (error: { readonly message: string }) =>
  new MoveStepFailed({ message: `${what}: ${error.message}` });

const short = (commit: string) => commit.slice(0, 7);

const commitPattern = /^[0-9a-f]{40,64}$/;

/** A branch name git would take for an option, or a path, never goes near a command. */
const branchOk = (name: string) =>
  /^[A-Za-z0-9._/+-]+$/.test(name) &&
  !name.startsWith("-") &&
  !name.includes("..") &&
  !name.endsWith(".lock");

const decodeRepo = Schema.decodeUnknownEffect(RepoSlug);

/** The arguments that make the worktree on the branch chosen for it, or detached. */
const addArgs = (
  chosen:
    | { readonly mode: "detach" }
    | { readonly mode: "create" | "existing"; readonly branch: string },
  target: string,
  head: string,
): ReadonlyArray<string> => {
  if (chosen.mode === "detach")
    return ["worktree", "add", "--quiet", "--detach", target, head];

  if (chosen.mode === "create")
    return ["worktree", "add", "--quiet", "-b", chosen.branch, target, head];

  return ["worktree", "add", "--quiet", target, chosen.branch];
};

export const make = (config: CheckoutsConfig) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkouts = yield* Checkouts;
    const git = yield* Git.make;
    const cfg = yield* resolve(config).pipe(Effect.orDie);
    const home = yield* Config.String("HOME").pipe(Config.withDefault("/"));

    const read = (args: ReadonlyArray<string>, cwd: string) =>
      git.run(args, { cwd }).pipe(Effect.map((out) => out.trim()));

    const succeeds = (
      args: ReadonlyArray<string>,
      cwd: string,
      env?: Readonly<Record<string, string>>,
    ) =>
      git.attempt(args, { cwd, ...(env !== undefined && { env }) }).pipe(
        Effect.map((out) => out.exitCode === 0),
        Effect.orElseSucceed(() => false),
      );

    const pack = Effect.fn("Folders.pack")(
      function* (directory: string) {
        const plain = CheckoutPack.cases.Plain.make({ directory });

        const top = yield* git
          .attempt(["rev-parse", "--show-toplevel"], { cwd: directory })
          .pipe(Effect.orElseSucceed(() => undefined));

        if (top === undefined || top.exitCode !== 0) return plain;

        const root = top.stdout.trim();

        const origin = yield* git
          .attempt(["remote", "get-url", "origin"], { cwd: root })
          .pipe(Effect.orElseSucceed(() => undefined));

        const repo =
          origin === undefined || origin.exitCode !== 0
            ? undefined
            : repoOfRemote(origin.stdout);

        if (repo === undefined) return plain;

        const head = yield* read(["rev-parse", "HEAD"], root);

        const branch = yield* git
          .attempt(["symbolic-ref", "--quiet", "--short", "HEAD"], {
            cwd: root,
          })
          .pipe(
            Effect.map((out) =>
              out.exitCode === 0 && out.stdout.trim() !== ""
                ? out.stdout.trim()
                : null,
            ),
            Effect.orElseSucceed(() => null),
          );

        const scratch = yield* fs.makeTempDirectoryScoped({
          prefix: "upkeep-move-",
        });

        const commits = Number(
          yield* read(
            ["rev-list", "--count", "HEAD", "--not", "--remotes"],
            root,
          ),
        );

        const bundleFile = path.join(scratch, "commits.bundle");

        if (commits > 0)
          yield* git.run(
            [
              "bundle",
              "create",
              "--quiet",
              bundleFile,
              "HEAD",
              "--not",
              "--remotes",
            ],
            { cwd: root },
          );

        // A throwaway index of everything here, untracked files included, so
        // the patch carries them without touching the real one
        const index = { GIT_INDEX_FILE: path.join(scratch, "index") };

        yield* git.run(["read-tree", "HEAD"], { cwd: root, env: index });
        yield* git.run(["add", "--all"], { cwd: root, env: index });

        const files = (yield* git.run(
          ["diff", "--cached", "--name-only", "HEAD"],
          { cwd: root, env: index },
        ))
          .split("\n")
          .filter((line) => line.trim() !== "").length;

        const patchFile = path.join(scratch, "changes.patch");

        if (files > 0)
          yield* git.run(
            ["diff", "--cached", "--binary", `--output=${patchFile}`, "HEAD"],
            { cwd: root, env: index },
          );

        const found = CheckoutPack.cases.Git.make({
          directory,
          repo,
          subdirectory: path.relative(root, directory),
          branch,
          head,
          commits,
          files,
          bundle:
            commits > 0 ? Base64.encode(yield* fs.readFile(bundleFile)) : "",
          patch: files > 0 ? Base64.encode(yield* fs.readFile(patchFile)) : "",
        });

        return found;
      },
      Effect.scoped,
      (effect, directory) =>
        effect.pipe(
          Effect.mapError(failed(`Couldn't read ${directory} to move it`)),
        ),
    );

    const decode = (what: string, text: string) =>
      Effect.fromResult(Base64.decode(text)).pipe(
        Effect.mapError(
          (error) =>
            new MoveStepFailed({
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
      mirror: string,
      branch: string | null,
      head: string,
    ) {
      if (branch === null || !branchOk(branch))
        return { mode: "detach", branch: null, note: null } as const;

      if (
        !(yield* succeeds(
          ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
          mirror,
        ))
      )
        return { mode: "create", branch, note: null } as const;

      const listed = yield* read(["worktree", "list", "--porcelain"], mirror);

      if (listed.split("\n").includes(`branch refs/heads/${branch}`))
        return {
          mode: "detach",
          branch: null,
          note: `It was on ${branch}, which is checked out in another worktree here, so this one is detached at ${short(head)}.`,
        } as const;

      if (
        !(yield* succeeds(
          ["merge-base", "--is-ancestor", `refs/heads/${branch}`, head],
          mirror,
        ))
      )
        return {
          mode: "detach",
          branch: null,
          note: `It was on ${branch}, which is at another commit here, so this worktree is detached at ${short(head)}.`,
        } as const;

      yield* git.run(["branch", "--force", branch, head], { cwd: mirror });

      return { mode: "existing", branch, note: null } as const;
    });

    const remove = Effect.fn("Folders.remove")(function* (made: {
      readonly mirror: string;
      readonly path: string;
    }) {
      yield* git
        .attempt(["worktree", "remove", "--force", made.path], {
          cwd: made.mirror,
        })
        .pipe(Effect.ignore);

      yield* fs
        .remove(made.path, { recursive: true, force: true })
        .pipe(Effect.ignore);

      yield* git
        .attempt(["worktree", "prune"], { cwd: made.mirror })
        .pipe(Effect.ignore);
    });

    const landGit = Effect.fnUntraced(function* (move: string, from: GitPack) {
      if (!commitPattern.test(from.head))
        return yield* new MoveStepFailed({
          message: `${from.head} isn't a commit`,
        });

      const slug = yield* decodeRepo(from.repo).pipe(
        Effect.mapError(failed(`${from.repo} isn't a repository`)),
      );

      const mirror = yield* checkouts
        .mirror(slug)
        .pipe(Effect.mapError(failed(`Couldn't get ${from.repo} here`)));

      const name = from.repo.slice(from.repo.indexOf("/") + 1);

      const id = (Hash.string(`${move}:${from.directory}`) >>> 0)
        .toString(16)
        .padStart(8, "0");

      const target = `${Paths.folder(cfg.worktrees, from.repo)}/moved-${Paths.clean(name)}-${id}`;
      const made = { mirror, path: target };

      const where = (branch: string | null, note: string | null): Landed => ({
        directory:
          from.subdirectory === ""
            ? target
            : path.join(target, from.subdirectory),
        branch,
        note,
        made,
      });

      if (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false))) {
        const admin = yield* read(
          ["rev-parse", "--absolute-git-dir"],
          target,
        ).pipe(Effect.orElseSucceed(() => undefined));

        const marked =
          admin === undefined
            ? undefined
            : yield* fs
                .readFileString(`${admin}/upkeep-moved`)
                .pipe(Effect.orElseSucceed(() => undefined));

        if (marked?.trim() === move) {
          const branch = yield* read(
            ["symbolic-ref", "--quiet", "--short", "HEAD"],
            target,
          ).pipe(Effect.orElseSucceed(() => null));

          return where(branch === "" ? null : branch, null);
        }

        yield* remove(made);
      }

      const scratch = yield* fs.makeTempDirectoryScoped({
        prefix: "upkeep-move-",
      });

      const moved = `refs/upkeep/moves/${id}`;

      if (from.bundle !== "") {
        const bundleFile = path.join(scratch, "commits.bundle");

        yield* fs.writeFile(bundleFile, yield* decode("commits", from.bundle));
        yield* git.run(
          [
            "fetch",
            "--quiet",
            "--no-write-fetch-head",
            bundleFile,
            `+HEAD:${moved}`,
          ],
          { cwd: mirror },
        );
      }

      if (
        !(yield* succeeds(["cat-file", "-e", `${from.head}^{commit}`], mirror))
      )
        return yield* new MoveStepFailed({
          message: `${short(from.head)} of ${from.repo} isn't here or on origin`,
        });

      const chosen = yield* branchFor(mirror, from.branch, from.head);

      yield* fs.makeDirectory(path.dirname(target), { recursive: true });

      yield* git.run(addArgs(chosen, target, from.head), { cwd: mirror });

      yield* git
        .attempt(["update-ref", "-d", moved], { cwd: mirror })
        .pipe(Effect.ignore);

      // A worktree without the changes would lose them quietly, so it goes
      yield* Effect.gen(function* () {
        if (chosen.mode === "create")
          yield* git
            .attempt(
              [
                "branch",
                `--set-upstream-to=origin/${chosen.branch}`,
                chosen.branch,
              ],
              { cwd: target },
            )
            .pipe(Effect.ignore);

        if (yield* fs.exists(path.join(target, ".gitmodules")))
          yield* git.run(
            ["submodule", "update", "--quiet", "--init", "--recursive"],
            { cwd: target },
          );

        if (from.patch !== "") {
          const patchFile = path.join(scratch, "changes.patch");

          yield* fs.writeFile(patchFile, yield* decode("changes", from.patch));
          yield* git.run(
            ["apply", "--binary", "--whitespace=nowarn", patchFile],
            { cwd: target },
          );
        }

        // The agent's shell runs in OpenCode's service, which would ask
        // before trusting a new worktree's mise config
        if (
          (yield* fs.exists(path.join(target, "mise.toml"))) ||
          (yield* fs.exists(path.join(target, ".mise.toml")))
        )
          yield* git
            .exec("mise", ["trust"], { cwd: target })
            .pipe(Effect.ignore);

        if (from.subdirectory !== "")
          yield* fs.makeDirectory(path.join(target, from.subdirectory), {
            recursive: true,
          });

        yield* fs.writeFileString(
          `${yield* read(["rev-parse", "--absolute-git-dir"], target)}/upkeep-moved`,
          move,
        );
      }).pipe(Effect.tapError(() => remove(made)));

      return where(chosen.branch, chosen.note);
    });

    const land = Effect.fn("Folders.land")(
      function* (move: string, folder: CheckoutPack) {
        if (Predicate.isTagged(folder, "Git"))
          return yield* landGit(move, folder);

        if (
          yield* fs
            .exists(folder.directory)
            .pipe(Effect.orElseSucceed(() => false))
        )
          return {
            directory: folder.directory,
            branch: null,
            note: null,
            made: undefined,
          } satisfies Landed;

        return {
          directory: home,
          branch: null,
          note: `${folder.directory} isn't here, so it works in the home folder.`,
          made: undefined,
        } satisfies Landed;
      },
      Effect.scoped,
      (effect, move, folder) =>
        effect.pipe(
          Effect.mapError((error) =>
            error instanceof MoveStepFailed
              ? error
              : failed(`Couldn't land ${folder.directory}`)(error),
          ),
        ),
    );

    return { pack, land, remove };
  });

export type Folders = Effect.Success<ReturnType<typeof make>>;
