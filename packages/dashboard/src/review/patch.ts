/**
 * Which of a review's file panels start open. The files themselves come from
 * `filesOf` in the api, the same split landing counts, so the sheet and the
 * land path can't disagree about what a patch holds.
 */
import type { FileChange } from "@upkeep/api/held/patch";

/** Lock and generated files start closed, as do the big ones: a change of a few lines starts open. */
export const startsOpen = (file: FileChange, index: number) =>
  index < 5 &&
  file.note === undefined &&
  file.added + file.removed <= 150 &&
  !/(?:^|\/)(?:bun\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|mise\.lock|[^/]+\.lock)$/.test(
    file.path,
  );
