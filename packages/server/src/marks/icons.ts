/**
 * Material Design Icons by name: the paths from `@mdi/js`, and the names and
 * aliases from `@mdi/svg`'s list, so a screen is sent only the icons it draws.
 */
import * as paths from "@mdi/js";
import meta from "@mdi/svg/meta.json" with { type: "json" };
import { type Icon, mostIcons } from "@upkeep/api/marks";

const pathOf: Readonly<Record<string, string | undefined>> = paths;

const exportName = (name: string) =>
  `mdi${name.replace(/(^|-)([a-z0-9])/g, (_, _dash, first: string) => first.toUpperCase())}`;

const catalogue = meta.flatMap(({ name, aliases }) => {
  const path = pathOf[exportName(name)];

  return path === undefined ? [] : [{ icon: { name, path }, aliases }];
});

const byName = new Map(catalogue.map(({ icon }) => [icon.name, icon]));

const byAlias = Map.groupBy(
  catalogue.flatMap(({ icon, aliases }) =>
    aliases.map((alias) => ({ alias, icon })),
  ),
  ({ alias }) => alias,
);

export const named = (name: string): Icon | undefined => byName.get(name);

export const matching = (word: string): ReadonlyArray<Icon> => {
  const exact = byName.get(word);

  return [
    ...(exact === undefined ? [] : [exact]),
    ...(byAlias.get(word) ?? []).map(({ icon }) => icon),
  ];
};

/** How well a name or alias matches, the lower the better, or nothing. */
const rank = (term: string, text: string) => {
  if (term === text) return 0;

  if (term.startsWith(text)) return 2;

  if (term.includes(`-${text}`)) return 4;

  return term.includes(text) ? 6 : undefined;
};

/** The icons whose name or alias matches, best first: how it matches, a name before an alias, then the shorter. */
export const search = (text: string): ReadonlyArray<Icon> => {
  const wanted = text.trim().toLowerCase().replace(/\s+/g, "-");

  if (wanted === "") return [];

  return catalogue
    .flatMap(({ icon, aliases }) => {
      const scores = [
        rank(icon.name, wanted),
        ...aliases.map((alias) => {
          const score = rank(alias, wanted);

          return score === undefined ? undefined : score + 1;
        }),
      ].filter((score) => score !== undefined);

      return scores.length === 0 ? [] : [{ icon, score: Math.min(...scores) }];
    })
    .toSorted(
      (a, b) =>
        a.score - b.score ||
        a.icon.name.length - b.icon.name.length ||
        a.icon.name.localeCompare(b.icon.name),
    )
    .slice(0, mostIcons)
    .map(({ icon }) => icon);
};
