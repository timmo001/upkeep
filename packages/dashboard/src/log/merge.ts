/**
 * The Log's two pure rules on the page: a tailed entry merged into the loaded
 * entries, and a page of older entries merged under them. The list is recent
 * first, by id (the server's ids sort by the time they were made, which its
 * `before` cursor relies on), and an id is in it once: a duplicate changes
 * nothing and hands back the same list, so a row the page already has is not
 * drawn again. The cursor for older rows only moves back, so a reconnect
 * doesn't undo the paging a reader did.
 */
import type { LogEntryId } from "@upkeep/api/ids";
import type { Entry } from "@upkeep/api/log/Schema";

const newer = (a: Entry, b: Entry) => (a.id > b.id ? -1 : a.id < b.id ? 1 : 0);

/** Puts `entry` where its id belongs, unless the list has it. */
export const mergeTail = (
  entries: ReadonlyArray<Entry>,
  entry: Entry,
): ReadonlyArray<Entry> => {
  let low = 0;
  let high = entries.length;

  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const found = entries[middle];

    if (found !== undefined && newer(found, entry) < 0) low = middle + 1;
    else high = middle;
  }

  if (entries[low]?.id === entry.id) return entries;

  return [...entries.slice(0, low), entry, ...entries.slice(low)];
};

/** Merges a page, in any order, into the list: each entry once, recent first. */
export const mergePage = (
  entries: ReadonlyArray<Entry>,
  page: ReadonlyArray<Entry>,
): ReadonlyArray<Entry> => {
  const have = new Set(entries.map((entry) => entry.id));
  const fresh = page.filter((entry) => !have.has(entry.id));

  if (fresh.length === 0) return entries;

  return [...entries, ...fresh]
    .toSorted(newer)
    .filter((entry, index, all) => all[index - 1]?.id !== entry.id);
};

/**
 * The cursor for older rows after a page arrives with `incoming`. Only an
 * older cursor, or the end, replaces the one held: a reconnect reads the
 * newest page again, and its cursor is newer than one a reader already paged
 * past; and once the end was reached, a newest page doesn't bring it back.
 */
export const cursorAfter = (
  held: { readonly next: LogEntryId | undefined; readonly exhausted: boolean },
  incoming: LogEntryId | undefined,
) => {
  if (incoming === undefined) return { next: undefined, exhausted: true };

  if (held.exhausted || (held.next !== undefined && incoming >= held.next))
    return held;

  return { next: incoming, exhausted: false };
};

/**
 * Coordinator talk in the words the Coordinators service writes it in, taken
 * apart: who it is from and to, and the kind of message. The sender is the
 * row's own coordinator; the rest is read from the text, and a row whose text
 * isn't one of the four shapes has no parts.
 */
export const talkOf = (text: string) => {
  const patterns = [
    ["handover", /^.+? handed over .+? to (.+?): /],
    ["ask", /^.+? asked (.+?): /],
    ["reply", /^.+? replied to (.+?): /],
    ["fyi", /^.+? sent (.+?) an FYI: /],
  ] as const;

  for (const [kind, pattern] of patterns) {
    const to = pattern.exec(text)?.[1];

    if (to !== undefined) return { kind, to };
  }

  return undefined;
};
