/**
 * The repository scan a coordinator's brief asks of the machine it runs on
 * (`worker.scanRepos`): for each repository, the local checkout `dot repo
 * list` names, its branch, worktrees, uncommitted files and unpushed
 * commits, and the commits on its default branch since a time, after a
 * short fetch. It only reads. A repository that has no checkout here, or
 * that git can't read in time, comes back marked unavailable with why, so
 * one bad repository never costs the rest; the whole scan keeps to a
 * deadline of its own, under the server's.
 */
import type { Scanned, ScannedRepo, ScanRepos } from "@upkeep/api/channel";
import type { RepoSlug } from "@upkeep/api/ids";
import { Clock, DateTime, Duration, Effect, Option, Schema } from "effect";
import * as Git from "../checkouts/Git.ts";

/** The scan's own deadline; the server waits a little longer. */
export const deadline = Duration.seconds(4);

/** A fetch that takes longer is given up on, and the scan reads what the checkout has. */
const fetchFor = Duration.seconds(2);

const listFor = Duration.seconds(2);

/** The most commits listed per repository. */
export const mostCommits = 50;

/** The most worktrees named per repository. */
const mostWorktrees = 20;

const Listed = Schema.Struct({
  path: Schema.NonEmptyString,
  github: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const decodeList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);

const decodeEntry = Schema.decodeUnknownOption(Listed);

/** The local path of each repository `dot repo list --json` printed, by its GitHub slug, lowercase. */
export const pathsOf = (output: string): ReadonlyMap<string, string> =>
  new Map(
    Option.getOrElse(decodeList(output), () => []).flatMap((entry) => {
      const listed = decodeEntry(entry);

      if (Option.isNone(listed)) return [];

      const { github, path } = listed.value;

      return github === undefined || github === null || github === ""
        ? []
        : [[github.toLowerCase(), path] as const];
    }),
  );

/**
 * The worktrees `git worktree list --porcelain` printed, without the first,
 * which is the checkout itself.
 */
export const worktreesOf = (porcelain: string) =>
  porcelain
    .split(/\n\s*\n/)
    .slice(1)
    .flatMap((block) => {
      const lines = block.split("\n");
      const path = lines.find((line) => line.startsWith("worktree "));
      const branch = lines.find((line) => line.startsWith("branch "));

      return path === undefined
        ? []
        : [
            {
              path: path.slice("worktree ".length).trim(),
              branch:
                branch === undefined
                  ? "(detached)"
                  : branch.slice("branch ".length).replace("refs/heads/", ""),
            },
          ];
    })
    .slice(0, mostWorktrees);

/** The commits of `git log --format=%h%x1f%s`, newest first as git printed them. */
export const commitsOf = (output: string) =>
  output.split("\n").flatMap((line) => {
    const [sha = "", ...subject] = line.split("\x1f");

    return sha.trim() === ""
      ? []
      : [{ sha: sha.trim(), subject: subject.join("\x1f").trim() }];
  });

const lines = (output: string) =>
  output.split("\n").filter((line) => line.trim() !== "").length;

export const make = Effect.gen(function* () {
  const git = yield* Git.make;

  const readIn = (cwd: string, args: ReadonlyArray<string>) =>
    git.run(args, { cwd }).pipe(Effect.map((out) => out.trim()));

  /** The default branch's remote ref, such as `origin/main`. */
  const defaultRef = Effect.fnUntraced(function* (cwd: string) {
    const head = yield* git.attempt(
      ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
      { cwd },
    );

    if (head.exitCode === 0 && head.stdout.trim() !== "")
      return head.stdout.trim();

    for (const candidate of ["origin/main", "origin/master"]) {
      const found = yield* git.attempt(
        ["rev-parse", "--verify", "--quiet", candidate],
        { cwd },
      );

      if (found.exitCode === 0) return candidate;
    }

    return undefined;
  });

  const scanOne = Effect.fnUntraced(function* (
    repo: RepoSlug,
    cwd: string,
    input: ScanRepos,
  ) {
    // A fetch that fails or is late leaves the refs as they were: stale, not wrong
    yield* git
      .attempt(["fetch", "--quiet", "--no-tags", "origin"], { cwd })
      .pipe(Effect.timeoutOption(fetchFor));

    const ref = yield* defaultRef(cwd);

    const commits =
      ref === undefined
        ? []
        : commitsOf(
            yield* readIn(cwd, [
              "log",
              "--no-merges",
              `--since=${DateTime.formatIso(input.since)}`,
              `--max-count=${mostCommits}`,
              "--format=%h%x1f%s",
              ref,
            ]),
          );

    const builds = yield* Effect.forEach(input.builds, (commit) =>
      git
        .attempt(["cat-file", "-e", `${commit}^{commit}`], { cwd })
        .pipe(Effect.map((out) => (out.exitCode === 0 ? [commit] : []))),
    ).pipe(Effect.map((found) => found.flat()));

    return {
      repo,
      checkout: {
        branch: yield* readIn(cwd, ["branch", "--show-current"]),
        worktrees: worktreesOf(
          yield* readIn(cwd, ["worktree", "list", "--porcelain"]),
        ),
        dirty: lines(yield* readIn(cwd, ["status", "--porcelain"])),
        unpushed: Number(
          yield* readIn(cwd, [
            "rev-list",
            "--count",
            "HEAD",
            "--not",
            "--remotes",
          ]),
        ),
      },
      builds,
      commits,
    } satisfies ScannedRepo;
  });

  const unavailable = (repo: RepoSlug, why: string) =>
    ({ repo, builds: [], commits: [], unavailable: why }) satisfies ScannedRepo;

  return Effect.fn("Scan.repos")(function* (input: ScanRepos) {
    const started = yield* Clock.currentTimeMillis;

    const listed = yield* git
      .exec("dot", ["repo", "list", "--json"])
      .pipe(Effect.timeoutOption(listFor), Effect.option);

    const paths =
      Option.isSome(listed) &&
      Option.isSome(listed.value) &&
      listed.value.value.exitCode === 0
        ? pathsOf(listed.value.value.stdout)
        : undefined;

    const one = (repo: RepoSlug) =>
      Effect.gen(function* () {
        if (paths === undefined)
          return unavailable(repo, "`dot repo list` isn't available here");

        const path = paths.get(repo.toLowerCase());

        if (path === undefined)
          return unavailable(repo, "no local checkout is listed here");

        const now = yield* Clock.currentTimeMillis;

        const left = Math.max(0, started + Duration.toMillis(deadline) - now);

        const read: Option.Option<ScannedRepo> = yield* scanOne(
          repo,
          path,
          input,
        ).pipe(
          Effect.timeoutOption(Duration.millis(left)),
          Effect.catch((error) =>
            Effect.succeed(
              Option.some(unavailable(repo, `git failed: ${error.message}`)),
            ),
          ),
        );

        return Option.getOrElse(read, () =>
          unavailable(repo, "the scan ran out of time"),
        );
      });

    return {
      repos: yield* Effect.forEach(input.repos, one, { concurrency: 6 }),
    } satisfies Scanned;
  });
});
