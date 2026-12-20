/**
 * The two pure rules every filter bar of a full-width sheet shares: a search
 * is words that must all be in a row's text, in any order and any case, and a
 * facet's counts say how many rows each of its values would show, so a chip
 * never lands on nothing.
 */

export const wordsOf = (query: string): ReadonlyArray<string> =>
  query.toLowerCase().split(/\s+/).filter(Boolean);

/** Whether every word of the query is somewhere in the text; an empty query matches all. */
export const matchesQuery = (text: string, query: string): boolean => {
  const lower = text.toLowerCase();

  return wordsOf(query).every((word) => lower.includes(word));
};

/** How many of the items fall under each key. */
export const countBy = <Item>(
  items: ReadonlyArray<Item>,
  key: (item: Item) => string,
): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>();

  for (const item of items) {
    const name = key(item);

    counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  return counts;
};
