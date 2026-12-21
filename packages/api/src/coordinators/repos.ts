/**
 * Which repositories a coordinator looks after: the remit's repositories and
 * those a path of its remit is in (for the brief's scan and counts), and what
 * the commits in the right column are read from, which also takes the
 * repositories its open work is in but keeps a path entry to its folder. Owner
 * patterns name no repository until one is seen, so they add none.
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

/** Where a coordinator's commits are read from: a whole repository, or one folder of it. */
export interface Source {
  readonly repo: RepoSlug;
  readonly path?: string;
}

/** A source as one string, to keep and compare it by. */
export const sourceKey = (source: Source) =>
  source.path === undefined ? source.repo : `${source.repo}:${source.path}`;

/**
 * What a coordinator's commits are read from: the repositories its remit names
 * and those its open work is in, whole, except that a repository the remit
 * only names a folder of (System Bridge's part of Home Assistant Core) stays
 * those folders, work or not, since the rest of it isn't the coordinator's.
 */
export const watchedSources = (
  coordinator: Pick<Coordinator, "remit">,
  work: ReadonlyArray<{ readonly repos: ReadonlyArray<RepoSlug> }>,
): ReadonlyArray<Source> => {
  const named = new Set(coordinator.remit.repos);

  const folders = coordinator.remit.paths.filter(
    (entry) => !named.has(entry.repo),
  );

  const foldered = new Set(folders.map((entry) => entry.repo));

  const whole = new Set([
    ...work.flatMap((item) => item.repos).filter((repo) => !foldered.has(repo)),
    ...named,
  ]);

  const found = new Map<string, Source>();

  for (const source of [
    ...[...whole].map((repo): Source => ({ repo })),
    ...folders.map((entry): Source => ({ repo: entry.repo, path: entry.path })),
  ])
    found.set(sourceKey(source), source);

  return [...found.values()];
};
