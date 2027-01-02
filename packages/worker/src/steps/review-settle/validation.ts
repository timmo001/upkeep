/**
 * What a review's landing needs decided from text, pure modules: the command
 * that validates a change before it lands, and the change's patch and commit
 * messages without the run trailers its builder's commits carry (the push
 * stamps the landing run's own, and refuses commits that carry another run's).
 */
import { madeByTrailer } from "@upkeep/api/github/Schema";
import type { ReviewCommit } from "@upkeep/api/held/Schema";

/**
 * The command to run before landing: the item's own `validateCmd`, else
 * `mise run check` when the repository has a `check` task, else none.
 */
export const validation = (
  validateCmd: string | undefined,
  repositoryHasCheck: boolean,
) => validateCmd ?? (repositoryHasCheck ? "mise run check" : undefined);

// A message's last line may have no newline after it
const trailer = new RegExp(`^${madeByTrailer}:.*(?:\\r?\\n|$)`, "gim");

/** The patch with every `Upkeep-Run` trailer line removed; diff lines start with a marker, so none are touched. */
export const withoutRunTrailers = (patch: string) => patch.replace(trailer, "");

/** The commits with the same lines off their messages, and no blank lines left where one ended. */
export const withoutRunTrailersOf = (commits: ReadonlyArray<ReviewCommit>) =>
  commits.map(({ sha, subject, message }): ReviewCommit => {
    if (message === undefined) return { sha, subject };

    const stripped = withoutRunTrailers(message);

    return {
      sha,
      subject,
      message: stripped === message ? message : `${stripped.trimEnd()}\n`,
    };
  });
