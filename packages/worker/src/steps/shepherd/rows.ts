/**
 * Which row of Shepherd's table a fix lands in, and so what happens to it.
 * The agent picks the row; the rules here can only move it somewhere
 * stricter: a fix of 60 or more lines or 3 or more files, or one touching
 * selectors, types, config or translation keys, can't land in a looser row,
 * and a row the agent didn't name properly counts as the strictest. Sizes
 * are the fix's own commits, without what merging the base brought in or, on
 * a stack, what rebasing it brought in. Pure: the table, the floors and the
 * decision are plain data and functions.
 */
import { ShepherdSetting } from "@upkeep/api/github/Schema";
import { Schema } from "effect";

/**
 * What happens to a fix: `ship` pushes it, `show` pushes it and marks it out
 * for him, `ask` holds it until he approves, and `follow-up` leaves it for a
 * follow-up issue, as it doesn't belong in the pull request.
 */
export const ShepherdOutcome = Schema.Literals([
  "ship",
  "show",
  "ask",
  "follow-up",
]);

export type ShepherdOutcome = typeof ShepherdOutcome.Type;

/** A kind of fix, and its outcome under each setting. */
export interface ShepherdRow {
  readonly row: string;
  readonly outcomes: Readonly<Record<ShepherdSetting, ShepherdOutcome>>;
}

const outcomes = (
  strict: ShepherdOutcome,
  standard: ShepherdOutcome,
  light: ShepherdOutcome,
  handsOff: ShepherdOutcome,
) => ({ strict, standard, light, "hands-off": handsOff });

/**
 * Every kind of fix and what each setting does with it, loosest first, as
 * the agent picks from. Rules can only move a fix to a stricter row.
 */
export const shepherdRows: ReadonlyArray<ShepherdRow> = [
  {
    row: "Check fixed in tests or fixtures only",
    outcomes: outcomes("ship", "ship", "ship", "ship"),
  },
  {
    row: "Base branch merge, lockfile",
    outcomes: outcomes("ship", "ship", "ship", "ship"),
  },
  {
    row: "Small docs, strings, skill text",
    outcomes: outcomes("ship", "ship", "ship", "ship"),
  },
  {
    row: "Conflict only in lockfiles, generated files or untouched lines",
    outcomes: outcomes("show", "show", "ship", "ship"),
  },
  {
    row: "Small fix for a Copilot comment",
    outcomes: outcomes("ask", "show", "ship", "ship"),
  },
  {
    row: "Turning down a Copilot comment",
    outcomes: outcomes("ask", "show", "ship", "ship"),
  },
  {
    row: "Check fix in real code, behaviour unchanged",
    outcomes: outcomes("ask", "show", "ship", "ship"),
  },
  {
    row: "Check fix that changes behaviour",
    outcomes: outcomes("ask", "ask", "show", "ship"),
  },
  {
    row: "Conflict that needed choices in real code",
    outcomes: outcomes("ask", "show", "show", "ship"),
  },
  {
    row: "New state or timing logic, or 60+ lines or 3+ files",
    outcomes: outcomes("ask", "ask", "show", "ship"),
  },
  {
    row: "A maintainer's decision: rename, design, scope",
    outcomes: outcomes("ask", "ask", "show", "ship"),
  },
  {
    row: "Selectors, types, config or translation keys",
    outcomes: outcomes("ask", "ask", "show", "ship"),
  },
  {
    row: "Turning down a person's comment",
    outcomes: outcomes("ask", "ask", "ask", "ship"),
  },
  {
    row: "Something that should be separate",
    outcomes: outcomes("ask", "ask", "ask", "follow-up"),
  },
];

/** How strict an outcome is: nothing is pushed from `ask` up. */
export const outcomeRank: Readonly<Record<ShepherdOutcome, number>> = {
  ship: 0,
  show: 1,
  ask: 2,
  "follow-up": 2,
};

/** The row a code-first fix, such as a clean base merge, lands in with no agent. */
export const baseMergeRow = "Base branch merge, lockfile";

const sizeRow = "New state or timing logic, or 60+ lines or 3+ files";

const sensitiveRow = "Selectors, types, config or translation keys";

/** The row taken when the agent named none that's in the table. */
export const unknownRow = "Something that should be separate";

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

export const rowNamed = (name: string | null) =>
  shepherdRows.find(
    (row) => row.row.toLowerCase() === name?.trim().toLowerCase(),
  );

/**
 * Where a fix lands under a setting: the agent's row, or a stricter one the
 * rules hold it to, whichever's outcome is strictest. A tie keeps the agent's.
 */
export const decide = (
  setting: ShepherdSetting,
  picked: string | null,
  size: Size,
) => {
  const named = rowNamed(picked) ?? rowNamed(unknownRow);

  const candidates = [named, ...floorRows(size).map(rowNamed)].flatMap((row) =>
    row === undefined ? [] : [row],
  );

  const chosen = candidates.reduce((strictest, row) =>
    outcomeRank[row.outcomes[setting]] >
    outcomeRank[strictest.outcomes[setting]]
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
export const tableFor = (setting: ShepherdSetting) =>
  [
    `| Kind of fix | Outcome under ${setting} |`,
    "| --- | --- |",
    ...shepherdRows.map((row) => `| ${row.row} | ${row.outcomes[setting]} |`),
  ].join("\n");

/** Lines and files from `git log --numstat`. */
export const sizeIn = (numstat: string): Size => {
  let lines = 0;
  const files = new Set<string>();

  for (const row of numstat.split("\n")) {
    const [added = "", removed = "", file = ""] = row.split("\t");

    if (file === "") continue;

    files.add(file);
    lines += (Number(added) || 0) + (Number(removed) || 0);
  }

  return { lines, files: [...files] };
};
