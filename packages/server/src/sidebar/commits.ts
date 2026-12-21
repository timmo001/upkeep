/**
 * The commits in the right column, the pure parts: GitHub's replies for a
 * repository's commits and for a comparison, the commit as the column holds
 * it, and the marking of each against the builds that run. A commit in
 * Upkeep's own repository is `not-live` until the build the server runs
 * contains it, then `live` (with the machines still behind it named); any
 * other commit, or one whose build GitHub couldn't be asked about, is only
 * `pushed`.
 */
import type { RepoSlug } from "@upkeep/api/ids";
import { type Commit, type Standing, upkeepRepo } from "@upkeep/api/sidebar";
import { Schema } from "effect";

/** One commit of `GET repos/<repo>/commits`. */
export const CommitReply = Schema.Struct({
  sha: Schema.String,
  html_url: Schema.String,
  commit: Schema.Struct({
    message: Schema.String,
    author: Schema.NullOr(
      Schema.Struct({ name: Schema.String, date: Schema.String }),
    ),
    committer: Schema.NullOr(Schema.Struct({ date: Schema.String })),
  }),
  author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
});

export type CommitReply = typeof CommitReply.Type;

/** The commits `head` has that `base` hasn't, as `GET repos/<repo>/compare/<base>...<head>` lists them. */
export const CompareReply = Schema.Struct({
  commits: Schema.Array(Schema.Struct({ sha: Schema.String })),
});

/** A commit as read, before it is marked. */
export type Read = Omit<Commit, "standing" | "build" | "behind">;

export const readOf = (repo: RepoSlug, reply: CommitReply): Read => {
  const first = reply.commit.message.split("\n")[0] ?? "";
  const when = reply.commit.committer?.date ?? reply.commit.author?.date;

  return {
    repo,
    sha: reply.sha,
    subject: first.trim(),
    author: reply.author?.login ?? reply.commit.author?.name ?? "",
    at: when === undefined ? 0 : Date.parse(when),
    url: reply.html_url,
  };
};

/** The shas of `main`'s commits a build doesn't contain, or `undefined` when GitHub couldn't be asked. */
export type Missing = ReadonlySet<string> | undefined;

export interface Builds {
  /** The version the server runs. */
  readonly server: string;
  readonly serverMissing: Missing;
  readonly machines: ReadonlyArray<{
    /** The name it is shown by. */
    readonly name: string;
    readonly missing: Missing;
  }>;
}

export const mark = (
  commits: ReadonlyArray<Read>,
  builds: Builds | undefined,
): ReadonlyArray<Commit> =>
  commits.map((commit): Commit => {
    const missing =
      commit.repo === upkeepRepo ? builds?.serverMissing : undefined;

    if (builds === undefined || missing === undefined)
      return { ...commit, standing: "pushed" satisfies Standing };

    if (missing.has(commit.sha))
      return { ...commit, standing: "not-live" satisfies Standing };

    const behind = builds.machines
      .filter((machine) => machine.missing?.has(commit.sha) === true)
      .map((machine) => machine.name);

    return {
      ...commit,
      standing: "live" satisfies Standing,
      build: builds.server,
      ...(behind.length > 0 && { behind }),
    };
  });

/** Newest first, the order every list in the column keeps; commits at the same time stay in the order they were read, which is GitHub's, child before parent. */
export const newestFirst = (commits: ReadonlyArray<Commit>) =>
  commits.toSorted((a, b) => b.at - a.at);
