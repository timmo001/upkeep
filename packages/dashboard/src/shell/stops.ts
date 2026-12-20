/**
 * Where the arrow keys take the focus along a list's rows: the pure step the
 * full-width sheets share, with the rows' ids in the order they are drawn.
 */
export type Key = "ArrowUp" | "ArrowDown" | "Home" | "End";

const keys: ReadonlyArray<string> = ["ArrowUp", "ArrowDown", "Home", "End"];

export const isKey = (key: string): key is Key => keys.includes(key);

/**
 * The row a key lands on from `from`: one down or up (stopping at the first
 * and last, not wrapping), home and end to the first and last. With no row to
 * start from, down lands on the first and up on the last. Nowhere (`undefined`)
 * when there are no rows.
 */
export const stepped = (
  stops: ReadonlyArray<string>,
  from: string | undefined,
  key: Key,
): string | undefined => {
  if (key === "Home") return stops[0];

  if (key === "End") return stops.at(-1);

  const at = from === undefined ? -1 : stops.indexOf(from);

  if (at === -1) return key === "ArrowDown" ? stops[0] : stops.at(-1);

  return stops[
    Math.min(stops.length - 1, Math.max(0, at + (key === "ArrowDown" ? 1 : -1)))
  ];
};
