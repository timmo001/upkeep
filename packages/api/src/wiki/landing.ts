/**
 * What one landing may take. Pure: rows in, rows out, so the server's landing
 * and the `wiki-filing` step's pick share one rule, and it's property-tested
 * without a checkout.
 *
 * A landing writes each page once per entry. Two rows for the same entry, or a
 * whole-page row (a new page, or a fix with no heading) beside anything else
 * for its page, would overwrite each other inside one commit, so the first
 * is taken and the rest wait for the next landing, each applied to the page as
 * the one before left it. The page after landing in batches is therefore the
 * page after applying the rows one at a time, in order.
 */

export interface Landable {
  readonly path: string;
  readonly kind: string;
  readonly heading?: string | null;
}

/** A proposal's heading as the entry it names: without its `#`s and space. */
export const named = (heading: string) =>
  heading.replace(/^#+[ \t]*/, "").trim();

/** Whether the row rewrites its whole page rather than one entry. */
const wholePage = (row: Landable) =>
  row.kind === "new-page" || row.heading === null || row.heading === undefined;

/**
 * The rows, in order, that one landing takes: per page, the longest run from
 * its first row in which no entry repeats and no whole-page row shares the
 * page. The run stops at the first row that doesn't fit, so a later row never
 * lands ahead of an earlier one for the same page. The first row always fits,
 * so repeated landings always finish.
 */
export const nextLanding = <Row extends Landable>(
  rows: ReadonlyArray<Row>,
): ReadonlyArray<Row> => {
  interface Page {
    taken: number;
    whole: boolean;
    closed: boolean;
    readonly entries: Set<string>;
  }

  const pages = new Map<string, Page>();
  const taking: Array<Row> = [];

  for (const row of rows) {
    const page = pages.get(row.path) ?? {
      taken: 0,
      whole: false,
      closed: false,
      entries: new Set<string>(),
    };

    pages.set(row.path, page);

    if (page.closed) continue;

    const entry =
      row.heading === null || row.heading === undefined
        ? ""
        : named(row.heading);

    const clashes = wholePage(row)
      ? page.taken > 0
      : page.whole || page.entries.has(entry);

    if (clashes) {
      page.closed = true;
      continue;
    }

    page.taken += 1;
    page.whole = wholePage(row);
    page.entries.add(entry);
    taking.push(row);
  }

  return taking;
};
