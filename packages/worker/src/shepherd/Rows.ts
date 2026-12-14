/**
 * Which row of Shepherd's table a fix lands in, and so what happens to it.
 * The agent picks the row; the rules here can only move it somewhere
 * stricter: a fix of 60 or more lines or 3 or more files, or one touching
 * selectors, types, config or translation keys, can't land in a looser row,
 * and a row the agent didn't name properly counts as the strictest. Sizes
 * are the fix's own commits, without what merging the base brought in, or,
 * on a stack, what rebasing it brought in and the layers' own commits it
 * copied.
 */
import { Domain } from "@upkeep/api";

const sizeRow = "New state or timing logic, or 60+ lines or 3+ files";

const sensitiveRow = "Selectors, types, config or translation keys";

/** The row taken when the agent named none that's in the table. */
const unknownRow = "Something that should be separate";

/** Files whose changes are selectors, types, config or translation keys. */
const sensitive =
  /(^|\/)(types?|config|translations?|locales?|i18n|selectors?)(\/|\.)|\.d\.ts$|(^|\/)(tsconfig|package)\.json$|(^|\/)strings\.json$|\.(ya?ml|toml|ini)$/i;

/** How big a fix is, from its own commits. */
export interface Size {
  readonly lines: number;
  readonly files: ReadonlyArray<string>;
}

/** The rows the rules hold a fix of this size and shape to, at least. */
export const floorRows = (size: Size) => [
  ...(size.lines >= 60 || size.files.length >= 3 ? [sizeRow] : []),
  ...(size.files.some((file) => sensitive.test(file)) ? [sensitiveRow] : []),
];

const rowNamed = (name: string | null) =>
  Domain.shepherdRows.find(
    (row) => row.row.toLowerCase() === name?.trim().toLowerCase(),
  );

/**
 * Where a fix lands under a setting: the agent's row, or a stricter one the
 * rules hold it to, whichever's outcome is strictest. A tie keeps the agent's.
 */
export const decide = (
  setting: Domain.ShepherdSetting,
  picked: string | null,
  size: Size,
) => {
  const named = rowNamed(picked) ?? rowNamed(unknownRow);

  const candidates = [named, ...floorRows(size).map(rowNamed)].flatMap((row) =>
    row === undefined ? [] : [row],
  );

  const chosen = candidates.reduce((strictest, row) =>
    Domain.outcomeRank[row.outcomes[setting]] >
    Domain.outcomeRank[strictest.outcomes[setting]]
      ? row
      : strictest,
  );

  return {
    row: chosen.row,
    outcome: chosen.outcomes[setting],
    /** Whether the rules moved it from the agent's pick. */
    raised: chosen.row !== named?.row,
  };
};

/** The table as the agent reads it, under the pull request's setting. */
export const tableFor = (setting: Domain.ShepherdSetting) =>
  [
    `| Kind of fix | Outcome under ${setting} |`,
    "| --- | --- |",
    ...Domain.shepherdRows.map(
      (row) => `| ${row.row} | ${row.outcomes[setting]} |`,
    ),
  ].join("\n");
