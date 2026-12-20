/**
 * What a review's landing needs decided from text, pure modules: the command
 * that validates a change before it lands, and the change's patch without the
 * run trailers its builder's commits carry (the push stamps the landing run's
 * own, and refuses commits that carry another run's).
 */
import { madeByTrailer } from "@upkeep/api/github/Schema";

/** Whether a `mise tasks ls --no-header` listing has a task called `name`. */
export const hasTask = (listing: string, name: string) =>
  listing.split("\n").some((line) => line.trim().split(/\s+/)[0] === name);

/**
 * The command to run before landing: the item's own `validateCmd`, else
 * `mise run check` when the repository has a `check` task, else none.
 */
export const validation = (
  validateCmd: string | undefined,
  repositoryHasCheck: boolean,
) => validateCmd ?? (repositoryHasCheck ? "mise run check" : undefined);

const trailer = new RegExp(`^${madeByTrailer}:.*\\r?\\n`, "gim");

/** The patch with every `Upkeep-Run` trailer line removed; diff lines start with a marker, so none are touched. */
export const withoutRunTrailers = (patch: string) => patch.replace(trailer, "");
