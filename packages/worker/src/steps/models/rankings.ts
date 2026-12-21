/**
 * The rankings model-check reads, as boards: one per source and task, each a
 * list of models with their figure and rank. LiveBench 2.0 gives a figure per
 * category in its `table.csv`, grouped by its `categories.json`; Arena's
 * dataset gives one row per model and effort, which is collapsed to the
 * model's best row. Parsing is pure and strict: a file that isn't the shape
 * it should be is an error for the caller to show, never guessed at.
 */
import { Source, SourceId, Task } from "@upkeep/api/infra/Recommendations";
import { Result, Schema } from "effect";
import { splitArena } from "./names.ts";

export const Row = Schema.Struct({
  name: Schema.NonEmptyString,
  value: Schema.Finite,
  rank: Schema.Int,
  /** What the figure is for: the effort an Arena row was for. */
  detail: Schema.optionalKey(Schema.String),
});

export interface Row extends Schema.Schema.Type<typeof Row> {}

export const Board = Schema.Struct({
  source: SourceId,
  task: Task,
  /** How many models the source ranks on it. */
  of: Schema.Int,
  rows: Schema.Array(Row),
});

export interface Board extends Schema.Schema.Type<typeof Board> {}

/** What the last read left: every board, and each source's status, kept between runs. */
export const Rankings = Schema.Struct({
  /** When the sources were last read, in epoch milliseconds. */
  fetchedAt: Schema.Number,
  sources: Schema.Array(Source),
  boards: Schema.Array(Board),
});

export interface Rankings extends Schema.Schema.Type<typeof Rankings> {}

/** LiveBench's category for each task. */
export const livebenchLabels: Readonly<Record<Task, string>> = {
  coding: "Coding",
  "long-agentic": "Long Agentic",
  research: "Research",
  reasoning: "Reasoning",
};

const tasks: ReadonlyArray<Task> = [
  "coding",
  "long-agentic",
  "research",
  "reasoning",
];

/** Rows of a CSV, with quoted fields (commas, doubled quotes) read as written. */
export const parseCsv = (
  text: string,
): ReadonlyArray<ReadonlyArray<string>> => {
  const rows: Array<Array<string>> = [];
  let row: Array<string> = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index);

    if (quoted) {
      if (char === '"' && text.charAt(index + 1) === '"') {
        field += '"';
        index++;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text.charAt(index + 1) === "\n") index++;

      row.push(field);
      field = "";

      if (row.some((each) => each !== "")) rows.push(row);

      row = [];
    } else field += char;
  }

  if (field !== "" || row.length > 0) {
    row.push(field);

    if (row.some((each) => each !== "")) rows.push(row);
  }

  return rows;
};

/** Competition ranks, best figure first: models on the same figure share a rank. */
const ranked = (
  rows: ReadonlyArray<{ readonly name: string; readonly value: number }>,
) =>
  rows
    .map((row) => ({
      ...row,
      rank: 1 + rows.filter((other) => other.value > row.value).length,
    }))
    .toSorted((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));

const isColumns = Schema.is(Schema.Array(Schema.String));

const decodeCategories = Schema.decodeUnknownResult(
  Schema.Record(Schema.String, Schema.Json),
);

export type Json = typeof Schema.Json.Type;

/** LiveBench's boards from its `table.csv` and the parsed `categories.json`. */
export const livebenchBoards = (
  csv: string,
  categories: Json,
): Result.Result<ReadonlyArray<Board>, string> => {
  const grouped = decodeCategories(categories);

  if (Result.isFailure(grouped))
    return Result.fail("categories.json isn't a map of categories");

  const [header, ...lines] = parseCsv(csv);

  if (header === undefined || header[0] !== "model")
    return Result.fail("table.csv doesn't start with a model column");

  const boards: Array<Board> = [];

  for (const task of tasks) {
    const label = livebenchLabels[task];
    const columns = grouped.success[label];

    if (!isColumns(columns) || columns.length === 0)
      return Result.fail(`categories.json has no ${label} category`);

    const indexes = columns.map((column) => header.indexOf(column));

    if (indexes.some((index) => index < 1))
      return Result.fail(`table.csv is missing a column of ${label}`);

    const rows: Array<{ name: string; value: number }> = [];

    for (const line of lines) {
      const name = line[0];
      const cells = indexes.map((index) => line[index]?.trim() ?? "");

      // An empty cell is no score, not a score of 0
      const values = cells.map((cell) =>
        cell === "" ? Number.NaN : Number(cell),
      );

      if (
        name !== undefined &&
        name !== "" &&
        values.every((value) => Number.isFinite(value))
      )
        rows.push({
          name,
          value: values.reduce((sum, value) => sum + value, 0) / values.length,
        });
    }

    boards.push({
      source: "livebench",
      task,
      of: rows.length,
      rows: ranked(rows),
    });
  }

  return Result.succeed(boards);
};

/** An Arena row as the dataset gives it, reduced to what the board needs. */
export interface ArenaRow {
  readonly name: string;
  readonly value: number;
  readonly rank: number;
}

/**
 * An Arena board: a model's rows for each effort are collapsed to its best,
 * which says its effort, and ranked as Arena ranked that row.
 */
export const arenaBoard = (
  source: "arena-agent" | "arena-webdev",
  rows: ReadonlyArray<ArenaRow>,
): Board => {
  const best = new Map<string, Row>();

  for (const row of rows) {
    const { name, effort } = splitArena(row.name);
    const held = best.get(name);

    if (held === undefined || row.value > held.value)
      best.set(name, {
        name,
        value: row.value,
        rank: row.rank,
        ...(effort !== undefined && { detail: effort }),
      });
  }

  return {
    source,
    task: source === "arena-agent" ? "long-agentic" : "coding",
    of: rows.length,
    rows: [...best.values()].toSorted(
      (a, b) => a.rank - b.rank || a.name.localeCompare(b.name),
    ),
  };
};
