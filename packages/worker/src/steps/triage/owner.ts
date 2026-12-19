/**
 * Where a triage issue belongs, a pure module: the repository its
 * fingerprint's unit or program is named after, among the followed ones and
 * those a coordinator's remit names, and the host it happened on, as the
 * subject `coordinators.route` ranks (repository, then machine, then a topic).
 * Triage names hosts its own way (`station`, `home-assistant`), so a host is
 * matched to one of Upkeep's machines by its id, its id's last word, or the
 * worker config's `hosts` map; one that is no machine (the Home Assistant
 * host) is routed by a topic of its own name, and by `host issues` after it.
 */
import type { RepoSlug } from "@upkeep/api/ids";

/** The topic of an issue no repository or machine places: whoever holds host issues. */
export const hostTopic = "host issues";

/** The topic a host's own coordinator holds, spelt as a remit does: `home-assistant` is `home assistant`. */
export const topicOfHost = (host: string) => host.replaceAll(/[-_]+/g, " ");

/**
 * The Upkeep machine a Triage host name is: the one `aliases` names for it,
 * else the one whose id it is, else the only one whose id ends in `-<host>`.
 * Only a machine in `machines` counts.
 */
export const machineOf = (
  host: string,
  machines: ReadonlyArray<string>,
  aliases: Readonly<Record<string, string>> = {},
): string | undefined => {
  const name = host.toLowerCase();

  const known = (id: string) =>
    machines.find((machine) => machine.toLowerCase() === id.toLowerCase());

  const alias = Object.entries(aliases).find(
    ([key]) => key.toLowerCase() === name,
  )?.[1];

  const aliased = alias === undefined ? undefined : known(alias);

  if (aliased !== undefined) return aliased;

  const exact = known(name);

  if (exact !== undefined) return exact;

  const ending = machines.filter((machine) =>
    machine.toLowerCase().endsWith(`-${name}`),
  );

  return ending.length === 1 ? ending[0] : undefined;
};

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
  /** The Upkeep machine the issue's host is, when it is one. */
  readonly machine?: string;
  /** The topics to route by, in order: the first that a coordinator holds wins. */
  readonly topics: ReadonlyArray<string>;
}

/** What to route by: the repository the program names, the machine its host is, and the topics to try. */
export const placeOf = (input: {
  readonly fingerprint: string;
  readonly hosts: ReadonlyArray<string>;
  readonly tracked: ReadonlyArray<RepoSlug>;
  /** The ids of Upkeep's machines. */
  readonly machines: ReadonlyArray<string>;
  /** Triage host names that aren't a machine's id or its last word, to the machine they are. */
  readonly aliases?: Readonly<Record<string, string>>;
}): Placed => {
  const program = programOf(input.fingerprint);

  const repo =
    program === undefined ? undefined : repoOf(program, input.tracked);

  const hosts = input.hosts.toSorted();

  const machine = hosts
    .map((host) => machineOf(host, input.machines, input.aliases))
    .find((found) => found !== undefined);

  const [first] = hosts;

  return {
    ...(repo !== undefined && { repo }),
    ...(machine !== undefined && { machine }),
    topics:
      machine === undefined && first !== undefined
        ? [topicOfHost(first), hostTopic]
        : [hostTopic],
  };
};
