/**
 * Where a triage issue belongs, a pure module: the repository its
 * fingerprint's unit or program is named after, among the followed ones and
 * those a coordinator's remit names, and the host it happened on, as the
 * subject `coordinators.route` ranks (repository, then machine, then the
 * `host issues` topic, which Machines holds).
 */
import type { RepoSlug } from "@upkeep/api/ids";

/** The topic of an issue no repository or host places: whoever holds host issues. */
export const hostTopic = "host issues";

/**
 * The unit or program a fingerprint names (`unit|upkeep-worker.service|exit-code`,
 * `log|conmon|...`), without its instance or suffix.
 */
export const programOf = (fingerprint: string): string | undefined => {
  const name = fingerprint.split("|")[1]?.trim();

  if (name === undefined || name === "") return undefined;

  const bare = name
    .replace(/@.*$/, "")
    .replace(/\.(service|scope|socket|timer|mount)$/, "");

  return bare === "" ? undefined : bare.toLowerCase();
};

/** The followed repository whose name is the program's, or its prefix before a `-`; the longest name wins. */
export const repoOf = (
  program: string,
  tracked: ReadonlyArray<RepoSlug>,
): RepoSlug | undefined => {
  const named = tracked
    .flatMap((repo) => {
      const name = (repo.split("/").at(1) ?? "").toLowerCase();

      return name !== "" && (program === name || program.startsWith(`${name}-`))
        ? [{ repo, name }]
        : [];
    })
    .toSorted(
      (a, b) => b.name.length - a.name.length || a.repo.localeCompare(b.repo),
    );

  return named[0]?.repo;
};

export interface Placed {
  readonly repo?: RepoSlug;
  readonly host?: string;
  readonly topic: string;
}

/** What to route by: the repository the program names, the first host (sorted), and the host-issues topic. */
export const placeOf = (input: {
  readonly fingerprint: string;
  readonly hosts: ReadonlyArray<string>;
  readonly tracked: ReadonlyArray<RepoSlug>;
}): Placed => {
  const program = programOf(input.fingerprint);

  const repo =
    program === undefined ? undefined : repoOf(program, input.tracked);

  const host = input.hosts.toSorted().at(0);

  return {
    ...(repo !== undefined && { repo }),
    ...(host !== undefined && { host }),
    topic: hostTopic,
  };
};
