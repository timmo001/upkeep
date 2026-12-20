/**
 * GitHub's one pure rule on the page: applying an `AttentionChange` to a
 * coordinator's rows. An `Upsert` changes or adds the one row of its `url`
 * and a `Remove` takes the one of its `url` away; neither touches another
 * row, and a `Remove` of a `url` the list doesn't have hands back the same
 * list, so nothing redraws. Rows asking him come first, then the most
 * recently updated, then by `url`, so the list is the same whether it was
 * loaded whole or built from changes.
 */
import { AttentionChange, type AttentionItem } from "@upkeep/api/github/Schema";
import { DateTime } from "effect";

export const before = (a: AttentionItem, b: AttentionItem) =>
  Number(b.asksYou) - Number(a.asksYou) ||
  DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt) ||
  (a.url < b.url ? -1 : a.url > b.url ? 1 : 0);

/** A list as the page shows it. */
const ordered = (items: ReadonlyArray<AttentionItem>) => items.toSorted(before);

/** The rows of several coordinators as one list: one row for each `url`, the last one read winning. */
export const merged = (items: ReadonlyArray<AttentionItem>) =>
  ordered([...new Map(items.map((item) => [item.url, item])).values()]);

/**
 * The address a row may link to: only a web address, so a `javascript:` or
 * `data:` url that got into an item never becomes an `href`.
 */
export const linkOf = (url: string) =>
  URL.canParse(url) && ["https:", "http:"].includes(new URL(url).protocol)
    ? url
    : undefined;

const without = (items: ReadonlyArray<AttentionItem>, at: number) => [
  ...items.slice(0, at),
  ...items.slice(at + 1),
];

const inserted = (items: ReadonlyArray<AttentionItem>, item: AttentionItem) => {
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
  items: ReadonlyArray<AttentionItem>,
  change: AttentionChange,
): ReadonlyArray<AttentionItem> =>
  AttentionChange.match(change, {
    Remove: (removed) => {
      const at = items.findIndex((found) => found.url === removed.url);

      return at === -1 ? items : without(items, at);
    },
    Upsert: (upsert) => {
      const at = items.findIndex((found) => found.url === upsert.item.url);

      if (at === -1) return inserted(items, upsert.item);

      const old = items[at];

      if (old !== undefined && before(old, upsert.item) === 0)
        return items.with(at, upsert.item);

      return inserted(without(items, at), upsert.item);
    },
  });
