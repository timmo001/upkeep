/**
 * One commit, or a comparison of two, as its page shows it:
 * `GET repos/<repo>/commits/<sha>` or `.../compare/<base>...<head>` read as the
 * user, and the unified diff put together from the files it lists, so the page
 * costs one call plus the two texts of each file sem-jiff reads. GitHub lists
 * the first 300 files and leaves a file's diff out when it is binary or big;
 * the diff here stops at 2 MiB. Each file left out says why in its place.
 */
import { GitHubUnavailable } from "@upkeep/api/github/Schema";
import { leftOut } from "@upkeep/api/held/patch";
import { maxPatchBytes } from "@upkeep/api/held/Schema";
import type { RepoSlug } from "@upkeep/api/ids";
import type { CommitCompare, CommitDetail } from "@upkeep/api/sidebar";
import { Effect, Schema } from "effect";
import type { UserGitHub } from "../github/UserGitHub.ts";
import { readable, semanticFiles } from "../pull-requests/semantic-files.ts";
import { CommitReply, readOf } from "./commits.ts";

/** The most files of one change that are given a semantic diff. */
export const maxCommitSemantic = 15;

const File = Schema.Struct({
  filename: Schema.String,
  previous_filename: Schema.optionalKey(Schema.String),
  status: Schema.String,
  additions: Schema.Int,
  deletions: Schema.Int,
  changes: Schema.Int,
  patch: Schema.optionalKey(Schema.String),
});

export type CommitFile = typeof File.Type;

const Reply = Schema.Struct({
  sha: Schema.NonEmptyString,
  html_url: Schema.NonEmptyString,
  commit: Schema.Struct({
    message: Schema.String,
    author: Schema.NullOr(
      Schema.Struct({ name: Schema.String, date: Schema.String }),
    ),
    committer: Schema.NullOr(Schema.Struct({ date: Schema.String })),
  }),
  author: Schema.NullOr(
    Schema.Struct({ login: Schema.String, avatar_url: Schema.String }),
  ),
  parents: Schema.Array(Schema.Struct({ sha: Schema.NonEmptyString })),
  stats: Schema.Struct({ additions: Schema.Int, deletions: Schema.Int }),
  files: Schema.optionalKey(Schema.Array(File)),
});

const decodeReply = Schema.decodeUnknownEffect(Schema.fromJsonString(Reply));

/** What GitHub said of a commit, before it is marked against the builds. */
export type Content = Omit<CommitDetail, "standing" | "build" | "behind">;

/** A commit GitHub doesn't have, in a repository the user can read or not. */
export class CommitNotFound extends Schema.TaggedError<CommitNotFound>()(
  "CommitNotFound",
  { repo: Schema.String, sha: Schema.String },
) {
  override get message() {
    return `${this.repo} has no commit ${this.sha} that you can read`;
  }
}

/** A base and head GitHub can't compare: one isn't there, they share no history, or the user can't read the repository. */
export class CompareNotFound extends Schema.TaggedError<CompareNotFound>()(
  "CompareNotFound",
  { repo: Schema.String, base: Schema.String, head: Schema.String },
) {
  override get message() {
    return `${this.repo} has nothing to compare between ${this.base} and ${this.head} that you can read`;
  }
}

const bytes = new TextEncoder();

const headerOf = (file: CommitFile) =>
  `diff --git a/${file.previous_filename ?? file.filename} b/${file.filename}`;

const renameOf = (file: CommitFile) =>
  file.previous_filename === undefined
    ? []
    : [`rename from ${file.previous_filename}`, `rename to ${file.filename}`];

const lines = (count: number) => `${count} ${count === 1 ? "line" : "lines"}`;

const counted = (file: CommitFile) =>
  `${lines(file.additions)} added and ${file.deletions} removed`;

/** A file's section of a unified diff, as git writes it, or undefined when GitHub gave no diff for lines it changed. */
const sectionOf = (file: CommitFile) => {
  const from = file.previous_filename ?? file.filename;
  const added = file.status === "added";
  const removed = file.status === "removed";

  // Only a file moved whole has nothing to say: no patch otherwise is a diff left out
  if (
    file.patch === undefined &&
    (file.changes > 0 || file.previous_filename === undefined)
  )
    return undefined;

  return `${[
    headerOf(file),
    ...(added ? ["new file mode 100644"] : []),
    ...(removed ? ["deleted file mode 100644"] : []),
    ...renameOf(file),
    ...(file.patch === undefined
      ? []
      : [
          `--- ${added ? "/dev/null" : `a/${from}`}`,
          `+++ ${removed ? "/dev/null" : `b/${file.filename}`}`,
          file.patch,
        ]),
  ].join("\n")}\n`;
};

/** The unified diff of the files, at most `limit` bytes, and the files whose diff is in it. */
export const patchOf = (
  files: ReadonlyArray<CommitFile>,
  limit: number = maxPatchBytes,
) => {
  const whole: Array<CommitFile> = [];
  let room = limit;

  const sections = files.map((file) => {
    const section = sectionOf(file);
    // A rename's names are only read from its own lines
    const header = [headerOf(file), ...renameOf(file)].join("\n");

    if (section === undefined)
      return leftOut(
        header,
        file.changes === 0
          ? "it's binary or empty, with no lines to show"
          : `${counted(file)}, too big for GitHub to show`,
      );

    const size = bytes.encode(section).length;

    if (size > room)
      return leftOut(
        header,
        `${counted(file)}, over the ${limit / 1024 / 1024} MiB shown here`,
      );

    room -= size;
    whole.push(file);

    return section;
  });

  return { patch: sections.join(""), whole };
};

/** The changed files of a patch to give a semantic diff, at most `maxCommitSemantic`. */
const semanticOf = (whole: ReadonlyArray<CommitFile>) =>
  readable(
    whole.map((file) => ({
      oldPath: file.previous_filename ?? file.filename,
      path: file.filename,
      bothSides:
        file.patch !== undefined &&
        file.status !== "added" &&
        file.status !== "removed",
    })),
    maxCommitSemantic,
  );

/** Reads a commit and its diff, with the semantic diff of up to `maxCommitSemantic` of its changed files against its first parent. */
export const readCommit = Effect.fn("Sidebar.readCommit")(function* (
  user: UserGitHub["Service"],
  repo: RepoSlug,
  ref: string,
) {
  const response = yield* user.use((github) =>
    github
      .send({ method: "GET", endpoint: `repos/${repo}/commits/${ref}` })
      .pipe(
        // 404 for a repository the user can't read, 422 for a sha it hasn't got
        Effect.catchTag("GitHubHttpError", (error) =>
          error.status === 404 || error.status === 422
            ? Effect.succeed(undefined)
            : Effect.fail(error),
        ),
      ),
  );

  if (response === undefined)
    return yield* new CommitNotFound({ repo, sha: ref });

  const found = yield* decodeReply(response.text).pipe(
    Effect.tapError(Effect.logError),
    Effect.mapError(
      () =>
        new GitHubUnavailable({
          message: "GitHub's answer for the commit couldn't be read",
        }),
    ),
  );

  const files = found.files ?? [];
  const { patch, whole } = patchOf(files);
  const parent = found.parents[0]?.sha;

  const compared = semanticOf(whole);

  const semantic =
    parent === undefined || compared.length === 0
      ? []
      : yield* user.use((github) =>
          semanticFiles(github, repo, compared, parent, found.sha),
        );

  const when = found.commit.committer?.date ?? found.commit.author?.date;

  return {
    repo,
    sha: found.sha,
    url: found.html_url,
    message: found.commit.message,
    author: found.author?.login ?? found.commit.author?.name ?? "",
    avatar: found.author?.avatar_url ?? null,
    at: when === undefined ? 0 : Date.parse(when),
    parents: found.parents.map((each) => each.sha),
    additions: found.stats.additions,
    deletions: found.stats.deletions,
    files: files.length,
    more: /rel="next"/.test(response.headers["link"] ?? ""),
    patch,
    semantic,
  } satisfies Content;
});

/** How many files GitHub lists for a comparison at most, so that many may not be all of them. */
const mostCompared = 300;

const Compared = Schema.Struct({
  html_url: Schema.NonEmptyString,
  total_commits: Schema.Int,
  merge_base_commit: Schema.Struct({ sha: Schema.NonEmptyString }),
  commits: Schema.Array(CommitReply),
  files: Schema.optionalKey(Schema.Array(File)),
});

const decodeCompared = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Compared),
);

/** A branch, tag or sha as part of an endpoint. */
const refPath = (ref: string) =>
  ref.split("/").map(encodeURIComponent).join("/");

/** Reads what `head` changes over `base`, its diff and semantic diffs taken from where `head` left `base`. */
export const readCompare = Effect.fn("Sidebar.readCompare")(function* (
  user: UserGitHub["Service"],
  repo: RepoSlug,
  base: string,
  head: string,
) {
  const response = yield* user.use((github) =>
    github
      .send({
        method: "GET",
        endpoint: `repos/${repo}/compare/${refPath(base)}...${refPath(head)}`,
      })
      .pipe(
        // 404 also for two commits with no history between them
        Effect.catchTag("GitHubHttpError", (error) =>
          error.status === 404 || error.status === 422
            ? Effect.succeed(undefined)
            : Effect.fail(error),
        ),
      ),
  );

  if (response === undefined)
    return yield* new CompareNotFound({ repo, base, head });

  const found = yield* decodeCompared(response.text).pipe(
    Effect.tapError(Effect.logError),
    Effect.mapError(
      () =>
        new GitHubUnavailable({
          message: "GitHub's answer for the comparison couldn't be read",
        }),
    ),
  );

  const files = found.files ?? [];
  const { patch, whole } = patchOf(files);
  const compared = semanticOf(whole);

  const semantic =
    compared.length === 0
      ? []
      : yield* user.use((github) =>
          semanticFiles(
            github,
            repo,
            compared,
            found.merge_base_commit.sha,
            head,
          ),
        );

  return {
    repo,
    base,
    head,
    url: found.html_url,
    total: found.total_commits,
    commits: found.commits
      .toReversed()
      .map((reply) => readOf(repo, reply))
      .map(({ sha, subject, author, at }) => ({ sha, subject, author, at })),
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    files: files.length,
    more: files.length >= mostCompared,
    patch,
    semantic,
  } satisfies CommitCompare;
});
