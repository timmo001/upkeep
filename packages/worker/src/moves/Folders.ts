/**
 * The folders of sessions that move to another machine, or are copied to the
 * server while they work (`Snapshotter.ts`). On the old machine
 * `pack` reads a Git checkout's commit, the commits on no remote as a bundle,
 * and its uncommitted changes, untracked files included, as a binary patch,
 * through a throwaway index so the real one isn't touched. Untracked files
 * that look like secrets stay where they are and are named in the pack
 * (`left`). `inspect` measures what a move would carry, and finds what it
 * can't, without changing anything. On the new one
 * `land` makes a fresh worktree of the same repository, from the mirror the
 * worker keeps, at that commit and on the same branch when it's free there,
 * with those changes in it. A folder that isn't a GitHub checkout carries
 * nothing and is found again where it sits, except one of Upkeep's scratch
 * folders, which is made again, empty, under the new machine's own. The old
 * checkout is never changed.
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
  Option,
  Path,
  Predicate,
  Schema,
} from "effect";
import { Base64 } from "effect/encoding";
import { uncover } from "../agents/run/RunSettings.ts";
import { Checkouts } from "../checkouts/Checkouts.ts";
import {
  type CheckoutsConfig,
  resolve,
  scratchRoot,
} from "../checkouts/Config.ts";
import * as Git from "../checkouts/Git.ts";
import * as Paths from "../checkouts/paths.ts";
import * as ScratchRepo from "../checkouts/scratchRepo.ts";
import type { Landing } from "./handoff.ts";
import { looksSecret, submoduleRefusal } from "./limits.ts";
import { repoOfRemote } from "./remote.ts";

type GitPack = Extract<CheckoutPack, { readonly _tag: "Git" }>;

/** Where a folder landed, and the worktree made for it, so a failure later can undo it. */
export interface Landed extends Landing {
  readonly made: { readonly mirror: string; readonly path: string } | undefined;
}

const failed = (what: string) => (error: { readonly message: string }) =>
  new MoveStepFailed({ message: `${what}: ${error.message}` });

const short = (commit: string) => commit.slice(0, 7);

/** What a move would carry from a folder, and why it can't, if it can't. */
export interface Inspected {
  readonly bytes: number;
  readonly refusal: string | undefined;
}

const nothing: Inspected = { bytes: 0, refusal: undefined };

const commitPattern = /^[0-9a-f]{40,64}$/;

/** For what reads a checkout an agent is working in: git takes no lock it can do without, so the agent's own commands never find the index locked. */
const unlocked = { GIT_OPTIONAL_LOCKS: "0" };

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
    const scratchRepo = yield* ScratchRepo.make;
    const cfg = yield* resolve(config).pipe(Effect.orDie);
    const home = yield* Config.String("HOME").pipe(Config.withDefault("/"));
    const scratches = yield* scratchRoot.pipe(Effect.orDie);

    /** A folder's name in Upkeep's scratch folder when it sits directly under it, links followed, so one leading out isn't. */
    const scratchName = (directory: string) =>
      Effect.all([fs.realPath(scratches), fs.realPath(directory)]).pipe(
        Effect.map(([root, real]) =>
          path.dirname(real) === root ? path.basename(real) : undefined,
        ),
        Effect.orElseSucceed(() => undefined),
      );

    /** This machine's scratch folder of that name, made if it isn't there, unless the name could lead out of it. */
    const scratchFolder = Effect.fnUntraced(function* (name: string) {
      if (name === "" || name === "." || /\.\.|\//.test(name)) return undefined;

      const folder = path.join(scratches, name);

      const linked = yield* fs.readLink(folder).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );

      if (linked) return undefined;

      yield* scratchRepo(folder);

      return folder;
    });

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

    /** The names a `-z` command lists, as git writes them, relative to `root`. */
    const names = (args: ReadonlyArray<string>, root: string) =>
      git
        .run(args, { cwd: root })
        .pipe(
          Effect.map((out) => out.split("\0").filter((each) => each !== "")),
        );

    /** The checkout a folder is in, when it's one of a GitHub repository: its top and the repository. */
    const checkoutOf = Effect.fnUntraced(function* (directory: string) {
      const top = yield* git
        .attempt(["rev-parse", "--show-toplevel"], { cwd: directory })
        .pipe(Effect.orElseSucceed(() => undefined));

      if (top === undefined || top.exitCode !== 0) return undefined;

      const root = top.stdout.trim();

      const origin = yield* git
        .attempt(["remote", "get-url", "origin"], { cwd: root })
        .pipe(Effect.orElseSucceed(() => undefined));

      const repo =
        origin === undefined || origin.exitCode !== 0
          ? undefined
          : repoOfRemote(origin.stdout);

      return repo === undefined ? undefined : { root, repo };
    });

    /** Files that look like secrets and the checkout doesn't track: they stay where they are. */
    const secretsOf = (root: string) =>
      names(["ls-files", "--others", "--exclude-standard", "-z"], root).pipe(
        Effect.map((untracked) => untracked.filter(looksSecret)),
      );

    /** The initialised submodules of a checkout that have commits on no remote or changes a move can't carry. */
    const changedSubmodules = Effect.fnUntraced(function* (root: string) {
      const listed = yield* git
        .attempt(
          [
            "submodule",
            "foreach",
            "--quiet",
            "--recursive",
            'printf "%s\\n" "$displaypath"',
          ],
          { cwd: root },
        )
        .pipe(Effect.orElseSucceed(() => undefined));

      if (listed === undefined || listed.exitCode !== 0) return [];

      const changed: Array<string> = [];

      for (const name of listed.stdout.split("\n")) {
        if (name === "") continue;

        const cwd = path.join(root, name);

        const status = yield* git
          .attempt(["status", "--porcelain"], { cwd, env: unlocked })
          .pipe(Effect.orElseSucceed(() => undefined));

        const ahead = yield* git
          .attempt(["rev-list", "--count", "HEAD", "--not", "--remotes"], {
            cwd,
          })
          .pipe(Effect.orElseSucceed(() => undefined));

        if (
          status?.stdout.trim() !== "" ||
          (ahead !== undefined && Number(ahead.stdout.trim()) > 0)
        )
          changed.push(name);
      }

      return changed;
    });

    /**
     * What a move would carry from a folder, in bytes, and why it can't carry
     * it, read without changing anything: the size of the changed and new
     * files, the secrets it leaves behind not counted, and of the commits on
     * no remote, and the submodules with changes of their own.
     */
    const inspect = Effect.fn("Folders.inspect")(
      function* (directory: string) {
        const found = yield* checkoutOf(directory);

        if (found === undefined) return nothing;

        const { root } = found;
        const left = new Set(yield* secretsOf(root));

        // Not `git diff`, which rewrites the index whatever it's told
        const changed = (yield* git.run(
          [
            "status",
            "--porcelain",
            "-z",
            "--no-renames",
            "--untracked-files=no",
          ],
          { cwd: root, env: unlocked },
        ))
          .split("\0")
          .filter((entry) => entry !== "")
          .map((entry) => entry.slice(3));

        const files = [
          ...changed,
          ...(yield* names(
            ["ls-files", "--others", "--exclude-standard", "-z"],
            root,
          )).filter((each) => !left.has(each)),
        ];

        const sizes = yield* Effect.forEach(
          files,
          (file) =>
            fs.stat(path.join(root, file)).pipe(
              Effect.map((info) => Number(info.size)),
              Effect.orElseSucceed(() => 0),
            ),
          { concurrency: 16 },
        );

        const unpushed = Number(
          (yield* read(
            [
              "rev-list",
              "--objects",
              "--disk-usage",
              "HEAD",
              "--not",
              "--remotes",
            ],
            root,
          )) || "0",
        );

        return {
          bytes: sizes.reduce((total, size) => total + size, 0) + unpushed,
          refusal: submoduleRefusal(yield* changedSubmodules(root)),
        };
      },
      (effect, directory) =>
        effect.pipe(
          Effect.mapError(failed(`Couldn't read ${directory} to move it`)),
        ),
    );

    const pack = Effect.fn("Folders.pack")(
      function* (directory: string) {
        const found = yield* checkoutOf(directory);

        if (found === undefined) {
          const name = yield* scratchName(directory);

          return CheckoutPack.cases.Plain.make({
            directory,
            ...(name !== undefined && { scratch: name }),
          });
        }

        const { root, repo } = found;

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
        // the patch carries them without touching the real one. Secrets git
        // doesn't track stay out of it, and so out of the pack and the
        // server's keeping
        const index = { GIT_INDEX_FILE: path.join(scratch, "index") };
        const left = yield* secretsOf(root);

        yield* git.run(["read-tree", "HEAD"], { cwd: root, env: index });
        yield* git.stage(
          [".", ...left.map((each) => `:(exclude,literal)${each}`)],
          { cwd: root, env: index },
        );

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

        // A commit made while it was read would leave the bundle and the patch
        // against another commit than `head`
        if ((yield* read(["rev-parse", "HEAD"], root)) !== head)
          return yield* new MoveStepFailed({
            message: `${directory} was committed to while it was read`,
          });

        const packed = CheckoutPack.cases.Git.make({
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
          left,
        });

        return packed;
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
      yield* uncover(made.path);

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

        if (folder.scratch !== undefined) {
          const made = yield* scratchFolder(folder.scratch);

          if (made !== undefined)
            return {
              directory: made,
              branch: null,
              note: "Upkeep's scratch folders aren't copied, so the files that were in yours didn't come.",
              made: undefined,
            } satisfies Landed;
        } else if (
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

    /**
     * What a folder holds now, to tell whether it's changed since it was
     * packed: a checkout's commit and each changed or new file's status, size
     * and time. A folder that carries nothing never changes.
     */
    const stamp = Effect.fn("Folders.stamp")(
      function* (directory: string) {
        const found = yield* checkoutOf(directory);

        if (found === undefined) return "plain";

        const { root } = found;
        const head = yield* read(["rev-parse", "HEAD"], root);

        const entries = (yield* git.run(
          [
            "status",
            "--porcelain",
            "-z",
            "--no-renames",
            "--untracked-files=all",
          ],
          { cwd: root, env: unlocked },
        ))
          .split("\0")
          .filter((entry) => entry !== "");

        const seen = yield* Effect.forEach(
          entries,
          (entry) =>
            fs.stat(path.join(root, entry.slice(3))).pipe(
              Effect.map(
                (info) =>
                  `${entry} ${info.size} ${Option.getOrUndefined(info.mtime)?.getTime()}`,
              ),
              Effect.orElseSucceed(() => entry),
            ),
          { concurrency: 16 },
        );

        return [head, ...seen].join("\n");
      },
      (effect, directory) =>
        effect.pipe(
          Effect.mapError(failed(`Couldn't read ${directory} to copy it`)),
        ),
    );

    return { inspect, pack, land, remove, checkoutOf, stamp };
  });

export type Folders = Effect.Success<ReturnType<typeof make>>;
