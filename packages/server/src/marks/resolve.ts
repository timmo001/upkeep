/**
 * Which mark each project has, as pure functions: a logo, else the icon set
 * for it, else for a repository one suggested by its name, else neither; and
 * its colour, which for a repository is its coordinator's unless one is set.
 */
import { route } from "@upkeep/api/coordinators/route";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import type { Held } from "@upkeep/api/held/Schema";
import { RepoSlug } from "@upkeep/api/ids";
import type { Marks, ProjectMark } from "@upkeep/api/infra/Schema";
import {
  type ColourName,
  type Icon,
  type Logo,
  type Mark,
  markColours,
} from "@upkeep/api/marks";
import { Schema } from "effect";

const isRepoSlug = Schema.is(RepoSlug);

/** The part of a slug after its owner. */
export const repoName = (slug: string) => slug.slice(slug.indexOf("/") + 1);

/** A name without its case, spaces and punctuation. */
const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** What's set for a key, however a slug's case was typed. */
export const markSet = (
  marks: Marks | undefined,
  key: string,
): ProjectMark | undefined =>
  marks?.[key] ??
  Object.entries(marks ?? {}).find(
    ([each]) => each.toLowerCase() === key.toLowerCase(),
  )?.[1];

export const coordinatorColour = (
  marks: Marks | undefined,
  id: string,
): ColourName => markSet(marks, id)?.colour ?? "slate";

/** The active coordinator whose remit a repository is in, else General. */
const ownerOf = (slug: string, coordinators: ReadonlyArray<Coordinator>) =>
  route({
    subject: isRepoSlug(slug) ? { repo: slug } : {},
    coordinators: coordinators.filter((each) => each.state === "active"),
    openWork: [],
  }).coordinator;

export const repositoryColour = (
  marks: Marks | undefined,
  slug: string,
  coordinators: ReadonlyArray<Coordinator>,
): ColourName =>
  markSet(marks, slug)?.colour ??
  coordinatorColour(marks, ownerOf(slug, coordinators));

/** The repository with a coordinator's own name, one in its remit first. */
export const namesake = (
  coordinator: Coordinator,
  slugs: ReadonlyArray<string>,
  coordinators: ReadonlyArray<Coordinator>,
): string | undefined => {
  const names = new Set([plain(coordinator.name), plain(coordinator.id)]);
  const named = slugs.filter((slug) => names.has(plain(repoName(slug))));

  return (
    named.find((slug) => ownerOf(slug, coordinators) === coordinator.id) ??
    named[0]
  );
};

/** The project a held item is about: its repository, else its coordinator, by name, with its lamp colour when it has one. */
export const projectOf = (
  { coordinator, about }: Pick<Held, "coordinator" | "about">,
  marks: Marks | undefined,
  coordinators: ReadonlyArray<Coordinator>,
) => {
  const { repo } = about;

  const colour =
    repo === undefined
      ? coordinatorColour(marks, coordinator)
      : repositoryColour(marks, repo, coordinators);

  const { lamp } = markColours[colour];

  const name =
    repo === undefined
      ? (coordinators.find((each) => each.id === coordinator)?.name ??
        coordinator)
      : repoName(repo);

  return lamp === null ? { name } : { name, colour: lamp };
};

export interface Catalogue {
  readonly named: (name: string) => Icon | undefined;
  /** The icons a word is the name or an alias of, the name first. */
  readonly matching: (word: string) => ReadonlyArray<Icon>;
}

export interface Projects {
  readonly marks: Marks | undefined;
  /** In the order they're suggested icons, each once. */
  readonly repositories: ReadonlyArray<string>;
  readonly coordinators: ReadonlyArray<Coordinator>;
  /** The logos found, by slug or coordinator id. */
  readonly logos: ReadonlyMap<string, Logo>;
}

/** Every repository's and coordinator's mark. A suggested icon is never one another project has. */
export const marksOf = (
  { marks, repositories, coordinators, logos }: Projects,
  icons: Catalogue,
): ReadonlyArray<Mark> => {
  const setIcon = (key: string) => {
    const name = markSet(marks, key)?.icon;

    return name === undefined ? undefined : icons.named(name);
  };

  const taken = new Set(
    Object.values(marks ?? {}).flatMap(({ icon }) =>
      icon === undefined ? [] : [icon],
    ),
  );

  // The last word first: the first ones are often a family's prefix
  const suggest = (slug: string) => {
    for (const word of repoName(slug)
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((each) => each !== "")
      .toReversed()) {
      const found = icons.matching(word).find((each) => !taken.has(each.name));

      if (found !== undefined) {
        taken.add(found.name);

        return found;
      }
    }

    return undefined;
  };

  const markOf = (
    key: string,
    colour: ColourName,
    icon: () => Icon | undefined,
  ): Mark => {
    const coloured = {
      key,
      colour: Object.assign({ name: colour }, markColours[colour]),
    };

    const logo = logos.get(key);

    if (logo !== undefined) return Object.assign(coloured, { logo });

    const found = icon();

    return found === undefined
      ? coloured
      : Object.assign(coloured, { icon: found });
  };

  return [
    ...repositories.map((slug) =>
      markOf(
        slug,
        repositoryColour(marks, slug, coordinators),
        () => setIcon(slug) ?? suggest(slug),
      ),
    ),
    ...coordinators.map(({ id }) =>
      markOf(id, coordinatorColour(marks, id), () => setIcon(id)),
    ),
  ];
};
