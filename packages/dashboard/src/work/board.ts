/**
 * Where the arrow keys take the focus on the board, as a pure step over the
 * cards' ids in the columns as they are drawn: up and down along a column,
 * home and end to its first and last card, and left and right to the next
 * column that has cards, on the same row or the last one it has.
 */
import { type Key, isKey, stepped } from "../shell/stops.ts";

export type BoardKey = Key | "ArrowLeft" | "ArrowRight";

export const isBoardKey = (key: string): key is BoardKey =>
  isKey(key) || key === "ArrowLeft" || key === "ArrowRight";

/**
 * The card a key lands on from `from`, stopping at the edges rather than
 * wrapping. With no card to start from, the keys that go on (down, right)
 * land on the first card and the ones that go back (up, left) on the last.
 * Nowhere (`undefined`) when there are no cards.
 */
export const boardStep = (
  columns: ReadonlyArray<ReadonlyArray<string>>,
  from: string | undefined,
  key: BoardKey,
): string | undefined => {
  const at = columns.findIndex(
    (column) => from !== undefined && column.includes(from),
  );

  if (at === -1) {
    const all = columns.flat();

    return key === "ArrowDown" || key === "ArrowRight" || key === "Home"
      ? all[0]
      : all.at(-1);
  }

  const column = columns[at] ?? [];

  if (key !== "ArrowLeft" && key !== "ArrowRight")
    return stepped(column, from, key);

  const step = key === "ArrowRight" ? 1 : -1;
  const row = from === undefined ? 0 : column.indexOf(from);

  for (let next = at + step; next >= 0 && next < columns.length; next += step) {
    const target = columns[next] ?? [];

    if (target.length > 0) return target[Math.min(row, target.length - 1)];
  }

  return from;
};
