/**
 * Live's one pure rule on the page: applying a `LiveChange` to the list of
 * items. An `Upsert` changes or adds the one item of its key, a `Remove`
 * takes the one of its key away, and neither touches another row; a `Remove`
 * of a key the list doesn't have hands back the same list, so nothing
 * redraws. The list stays in the server's snapshot order, oldest first and
 * then by key, so a snapshot followed by its changes is the later snapshot.
 */
import { LiveChange, LiveItem } from "@upkeep/api/live/Schema";
import { DateTime } from "effect";

/** The item's key, as Live's `changes` and `explain` name it: `session:<id>`, `run:<id>` or `check:<id>`. */
export const keyOf = (item: LiveItem): string =>
  LiveItem.match(item, {
    Session: (found) => `session:${found.session}`,
    Run: (found) => `run:${found.run}`,
    Check: (found) => `check:${found.check}`,
  });

/** The snapshot's order: longest running first, then by key. */
export const before = (a: LiveItem, b: LiveItem) =>
  DateTime.toEpochMillis(a.since) - DateTime.toEpochMillis(b.since) ||
  (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0);

const without = (items: ReadonlyArray<LiveItem>, at: number) => [
  ...items.slice(0, at),
  ...items.slice(at + 1),
];

const inserted = (items: ReadonlyArray<LiveItem>, item: LiveItem) => {
  let low = 0;
  let high = items.length;

  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const found = items[middle];

    if (found !== undefined && before(found, item) < 0) low = middle + 1;
    else high = middle;
  }

  return [...items.slice(0, low), item, ...items.slice(low)];
};

export const applyChange = (
  items: ReadonlyArray<LiveItem>,
  change: LiveChange,
): ReadonlyArray<LiveItem> =>
  LiveChange.match(change, {
    Upsert: ({ item }) => {
      const key = keyOf(item);
      const at = items.findIndex((found) => keyOf(found) === key);

      if (at === -1) return inserted(items, item);

      const old = items[at];

      if (old !== undefined && before(old, item) === 0)
        return items.with(at, item);

      return inserted(without(items, at), item);
    },
    Remove: ({ key }) => {
      const at = items.findIndex((found) => keyOf(found) === key);

      return at === -1 ? items : without(items, at);
    },
  });
