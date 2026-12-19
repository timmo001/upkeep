/**
 * The import's ledger: one line per legacy table, saying how many rows were
 * in it and what became of each: imported, rolled up, exported or dropped,
 * each count with its reason. A line is balanced when the four add up to the
 * manifest's count; an import with an unbalanced line fails, naming the
 * table and the gap. Plain data, so it's written beside the new store and
 * kept in the trial's evidence.
 */
import { Data, Schema } from "effect";

export type Outcome = "imported" | "rolled-up" | "exported" | "dropped";

export const outcomes: ReadonlyArray<Outcome> = [
  "imported",
  "rolled-up",
  "exported",
  "dropped",
];

export const Part = Schema.Struct({
  outcome: Schema.Literals(["imported", "rolled-up", "exported", "dropped"]),
  count: Schema.Int,
  reason: Schema.String,
});

export interface Part extends Schema.Schema.Type<typeof Part> {}

export const LedgerLine = Schema.Struct({
  table: Schema.String,
  rows: Schema.Int,
  imported: Schema.Int,
  rolledUp: Schema.Int,
  exported: Schema.Int,
  dropped: Schema.Int,
  parts: Schema.Array(Part),
});

export interface LedgerLine extends Schema.Schema.Type<typeof LedgerLine> {}

/** A count of rows by outcome and reason, built up as a table is read. */
export interface Tally {
  readonly add: (outcome: Outcome, reason: string, count?: number) => void;
  readonly parts: () => ReadonlyArray<Part>;
}

export const startTally = (): Tally => {
  const counts = new Map<string, Part>();

  return {
    add: (outcome, reason, count = 1) => {
      const key = `${outcome}\u0000${reason}`;
      const known = counts.get(key);

      counts.set(key, {
        outcome,
        reason,
        count: (known?.count ?? 0) + count,
      });
    },
    parts: () => [...counts.values()],
  };
};

const total = (parts: ReadonlyArray<Part>, outcome: Outcome) =>
  parts
    .filter((part) => part.outcome === outcome)
    .reduce((sum, part) => sum + part.count, 0);

/** A table's line from the rows the manifest counted and what its tally saw. */
export const lineOf = (
  table: string,
  rows: number,
  tally: Tally,
): LedgerLine => {
  const parts = tally.parts();

  return {
    table,
    rows,
    imported: total(parts, "imported"),
    rolledUp: total(parts, "rolled-up"),
    exported: total(parts, "exported"),
    dropped: total(parts, "dropped"),
    parts,
  };
};

/** Rows the manifest counted that no outcome accounts for; negative when more were accounted for than counted. */
export const gapOf = (line: LedgerLine) =>
  line.rows - (line.imported + line.rolledUp + line.exported + line.dropped);

export class Unbalanced extends Data.TaggedError("Unbalanced")<{
  readonly table: string;
  readonly gap: number;
}> {
  override get message() {
    return `${this.table} doesn't balance: ${this.gap} of its rows have no outcome`;
  }
}

/** The first line that doesn't balance, if any. */
export const firstUnbalanced = (lines: ReadonlyArray<LedgerLine>) => {
  const line = lines.find((each) => gapOf(each) !== 0);

  return line === undefined
    ? undefined
    : new Unbalanced({ table: line.table, gap: gapOf(line) });
};

/** The ledger as the terminal and the trial's evidence show it. */
export const render = (lines: ReadonlyArray<LedgerLine>) => {
  const width = Math.max(5, ...lines.map((line) => line.table.length));

  const header = `${"table".padEnd(width)}  ${"rows".padStart(8)}  ${"imported".padStart(8)}  ${"rolled".padStart(8)}  ${"exported".padStart(8)}  ${"dropped".padStart(8)}`;

  const rows = lines.map(
    (line) =>
      `${line.table.padEnd(width)}  ${String(line.rows).padStart(8)}  ${String(line.imported).padStart(8)}  ${String(line.rolledUp).padStart(8)}  ${String(line.exported).padStart(8)}  ${String(line.dropped).padStart(8)}${gapOf(line) === 0 ? "" : `  GAP ${gapOf(line)}`}`,
  );

  return [header, ...rows].join("\n");
};
