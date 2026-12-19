/**
 * Reads the wiki's interests page into the areas he follows, a pure module:
 * each `##` heading is an area, and its bullets are a crosswalk of selectors,
 * `- repos: a/b, c/d`, `- labels: integration: hue, new-feature`,
 * `- paths: src/voice` and `- blog: Voice`, one line each, comma separated.
 */

export interface Area {
  readonly name: string;
  readonly repos: ReadonlyArray<string>;
  readonly labels: ReadonlyArray<string>;
  readonly paths: ReadonlyArray<string>;
  readonly blog: ReadonlyArray<string>;
}

const keys = {
  repo: "repos",
  repos: "repos",
  repositories: "repos",
  label: "labels",
  labels: "labels",
  path: "paths",
  paths: "paths",
  blog: "blog",
  blogs: "blog",
  category: "blog",
  categories: "blog",
} as const;

const isKey = (name: string): name is keyof typeof keys =>
  Object.hasOwn(keys, name);

const split = (value: string) =>
  value
    .split(",")
    .map((part) => part.trim().replaceAll(/^`|`$/g, ""))
    .filter((part) => part !== "");

export const parseAreas = (markdown: string): ReadonlyArray<Area> => {
  const areas: Array<{
    name: string;
    repos: Array<string>;
    labels: Array<string>;
    paths: Array<string>;
    blog: Array<string>;
  }> = [];

  for (const line of markdown.replaceAll("\r\n", "\n").split("\n")) {
    const heading = /^#{2,3}\s+(.+?)\s*$/.exec(line);

    if (heading?.[1] !== undefined) {
      areas.push({
        name: heading[1],
        repos: [],
        labels: [],
        paths: [],
        blog: [],
      });

      continue;
    }

    const current = areas.at(-1);
    const bullet = /^\s*[-*]\s+([A-Za-z ]+?):\s*(.*)$/.exec(line);

    if (current === undefined || bullet?.[1] === undefined) continue;

    const name = bullet[1].trim().toLowerCase();

    if (isKey(name)) current[keys[name]].push(...split(bullet[2] ?? ""));
  }

  return areas;
};

/**
 * The areas he follows: those `settings` names (all of them when it names
 * none), narrowed to `only` when a call asks for some. Names match ignoring case.
 */
export const followed = (
  areas: ReadonlyArray<Area>,
  settings: ReadonlyArray<string>,
  only: ReadonlyArray<string> | undefined,
) => {
  const lower = (names: ReadonlyArray<string>) =>
    new Set(names.map((name) => name.toLowerCase()));

  const mine = lower(settings);
  const narrow = only === undefined ? undefined : lower(only);

  return areas.filter(
    (area) =>
      (mine.size === 0 || mine.has(area.name.toLowerCase())) &&
      (narrow === undefined || narrow.has(area.name.toLowerCase())),
  );
};

/** The area a repository belongs to, if any. */
export const areaOf = (areas: ReadonlyArray<Area>, repo: string) =>
  areas.find((area) =>
    area.repos.some((each) => each.toLowerCase() === repo.toLowerCase()),
  );
