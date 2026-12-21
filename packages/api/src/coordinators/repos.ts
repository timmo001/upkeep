/**
 * Which repositories a coordinator looks after, for everything that reads a
 * coordinator's repositories (the brief's scan and counts, the commits in the
 * right column): its remit's repositories and those a path of its remit is in,
 * and the repositories its open work is in. Owner patterns name no repository
 * until one is seen, so they add none.
 */
import type { RepoSlug } from "../ids.ts";
import type { Coordinator } from "./Schema.ts";

/** The repositories the remit names, each once, with those of its paths. */
export const remitRepos = (
  coordinator: Pick<Coordinator, "remit">,
): ReadonlyArray<RepoSlug> => [
  ...new Set([
    ...coordinator.remit.repos,
    ...coordinator.remit.paths.map((entry) => entry.repo),
  ]),
];

/** The repositories the open work is in first, then the remit's, each once. */
export const watchedRepos = (
  coordinator: Pick<Coordinator, "remit">,
  work: ReadonlyArray<{ readonly repos: ReadonlyArray<RepoSlug> }>,
): ReadonlyArray<RepoSlug> => [
  ...new Set([
    ...work.flatMap((item) => item.repos),
    ...remitRepos(coordinator),
  ]),
];
