/**
 * Which repository an agent's row belongs to and what its row says, as pure
 * functions so they can be property-tested. The repositories come from the
 * server (`/api/repositories`, which asks `dot`); nothing here names one.
 *
 * A session's repository is the first of these that finds exactly one:
 * its directory inside a repository's path (the longest path wins, so a
 * repository nested in another is its own), or one of Upkeep's own worktrees,
 * `<root>/<folder>/upkeep-<id>`, whose folder is a repository's `owner-name`
 * or its directory name; else the repository its title's prefix names, by
 * name, alias or the short name of its slug; else the one repository its work
 * touches. None found means no badge and the title as it is.
 *
 * The badge is the repository's name, unless that is the coordinator group's
 * own name (case and punctuation ignored); the title loses a prefix naming
 * that repository. Display only: nothing here is written back.
 */
import type { Repository } from "@upkeep/api/repositories";

/** The letters and digits of a name, lowercase: what "the same name" compares. */
export const normal = (text: string) =>
  text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const basename = (path: string) =>
  path.replace(/\/+$/, "").split("/").pop() ?? "";

/** A prefix is a short run before the first `: `, the way agents title their sessions. */
const prefixPattern = /^([^:\n]{1,40}):\s+(\S[\s\S]*)$/;

const prefixOf = (title: string) => prefixPattern.exec(title)?.[1];

const keysOf = (repository: Repository) =>
  [
    repository.name,
    ...repository.aliases,
    repository.slug?.split("/")[1] ?? "",
  ].flatMap((text) => {
    const key = normal(text);

    return key === "" ? [] : [key];
  });

const inside = (directory: string, path: string) => {
  const root = path.replace(/\/+$/, "");

  return directory === root || directory.startsWith(`${root}/`);
};

/** Upkeep's own worktree of a repository: the folder it sits in, which names the repository. */
const worktreeFolder = (directory: string) => {
  const parts = directory.replace(/\/+$/, "").split("/");
  const leaf = parts.at(-1) ?? "";

  return leaf.startsWith("upkeep-") ? parts.at(-2)?.toLowerCase() : undefined;
};

const only = <A>(found: ReadonlyArray<A>) =>
  found.length === 1 ? found[0] : undefined;

const byDirectory = (
  repositories: ReadonlyArray<Repository>,
  directory: string,
): Repository | undefined => {
  const within = repositories
    .filter((repository) => inside(directory, repository.path))
    .toSorted((a, b) => b.path.length - a.path.length);

  if (within[0] !== undefined) return within[0];

  const folder = worktreeFolder(directory);

  if (folder === undefined) return undefined;

  return (
    only(
      repositories.filter(
        (repository) =>
          repository.slug?.replace("/", "-").toLowerCase() === folder,
      ),
    ) ??
    only(
      repositories.filter(
        (repository) => basename(repository.path).toLowerCase() === folder,
      ),
    )
  );
};

const byPrefix = (
  repositories: ReadonlyArray<Repository>,
  title: string,
): Repository | undefined => {
  const prefix = prefixOf(title);

  if (prefix === undefined) return undefined;

  const wanted = normal(prefix);

  return only(
    repositories.filter((repository) => keysOf(repository).includes(wanted)),
  );
};

export interface Subject {
  readonly title: string;
  readonly directory: string | undefined;
  /** The repositories (`owner/name`) of the work the session was started for. */
  readonly slugs: ReadonlyArray<string>;
}

/** The repository a session belongs to, or none when nothing finds exactly one. */
export const repositoryOf = (
  repositories: ReadonlyArray<Repository>,
  subject: Subject,
): Repository | undefined => {
  if (repositories.length === 0) return undefined;

  const [slug, ...more] = subject.slugs;

  return (
    (subject.directory === undefined
      ? undefined
      : byDirectory(repositories, subject.directory)) ??
    byPrefix(repositories, subject.title) ??
    (slug === undefined || more.length > 0
      ? undefined
      : repositories.find(
          (repository) => repository.slug?.toLowerCase() === slug.toLowerCase(),
        ))
  );
};

/**
 * The repository's name as a badge, unless it is the coordinator group's own
 * name (case and punctuation ignored), which the group's heading already says.
 */
export const badgeOf = (
  repository: Repository | undefined,
  group: string,
): string | undefined =>
  repository === undefined || normal(repository.name) === normal(group)
    ? undefined
    : repository.name;

/** A title without a leading "<prefix>: " that names the repository; any other prefix stays. */
export const unprefixed = (
  title: string,
  repository: Repository | undefined,
): string => {
  const prefix = prefixOf(title);
  const rest = prefixPattern.exec(title)?.[2]?.trim();

  return repository !== undefined &&
    prefix !== undefined &&
    rest !== undefined &&
    keysOf(repository).includes(normal(prefix))
    ? rest
    : title;
};
