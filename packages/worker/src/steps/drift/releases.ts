/**
 * The newest release of a tool: its latest GitHub release, or, when the tool
 * follows tags or prereleases, the newest tag matching its pattern, read with
 * `git ls-remote` from the same remote Checkouts clones from. A tool with no
 * releases or tags is a problem with the repository that names it; a rate
 * limit or a lost connection is transient.
 */
import { Api, GitHub, type GitHubError } from "@timmo001/effect-gh";
import type { RepoSlug } from "@upkeep/api/ids";
import { Effect, Predicate, Schema } from "effect";
import { CheckoutsConfig, defaultRemote } from "../../checkouts/Config.ts";
import * as Git from "../../checkouts/Git.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import { GitHubAccess, githubFailure } from "../../runtime/GitHub.ts";
import { failure, ofGit, RepoProblem } from "./Problem.ts";
import { newestTag } from "./versions.ts";

const LatestRelease = Schema.Struct({ tag_name: Schema.String });

/** What identifies the release a tool follows. */
export interface Followed {
  readonly repo: RepoSlug;
  readonly tags?: string | undefined;
  readonly prereleases?: boolean | undefined;
}

/** A GitHub failure as the repository's, when it says there's nothing there, else as the step's. */
export const ofGitHub = (error: GitHubError, what: string) =>
  Predicate.isTagged(error, "GitHubHttpError") && error.status === 404
    ? new RepoProblem({ message: `${what} isn't on GitHub` })
    : githubFailure("drift", error);

/** The newest tag of `repo` matching `pattern`, from the remote's tag list. */
export const tagsOf = Effect.fn("drift.tags")(function* (
  repo: RepoSlug,
  pattern: string,
  prereleases: boolean,
) {
  const worker = yield* WorkerConfig;

  const checkouts = yield* worker
    .section("checkouts", CheckoutsConfig)
    .pipe(Effect.mapError((error) => failure(error.message, false)));

  const git = yield* Git.make;
  const remote = (checkouts.remote ?? defaultRemote).replaceAll("{repo}", repo);

  const listed = yield* git
    .run(["ls-remote", "--tags", "--refs", remote])
    .pipe(Effect.mapError(ofGit));

  const tags = listed
    .split("\n")
    .flatMap((line) => line.split("\trefs/tags/").slice(1));

  const tag = newestTag(tags, pattern, prereleases);

  if (tag === undefined)
    return yield* new RepoProblem({
      message: `${repo} has no tag matching ${pattern === "" ? "a version" : pattern}`,
    });

  return tag;
});

export const latest = Effect.fn("drift.latest")(function* (tool: Followed) {
  if (tool.tags === undefined && tool.prereleases !== true) {
    const access = yield* GitHubAccess;
    const client = yield* access.client({ repo: tool.repo, use: "read" });

    const release = yield* Api.json(
      {
        endpoint: `repos/${tool.repo}/releases/latest`,
        method: "GET",
      },
      LatestRelease,
    ).pipe(
      Effect.provideService(GitHub, client),
      Effect.mapError((error) =>
        ofGitHub(error, `${tool.repo}'s latest release`),
      ),
    );

    return release.tag_name;
  }

  return yield* tagsOf(tool.repo, tool.tags ?? "", tool.prereleases === true);
});
