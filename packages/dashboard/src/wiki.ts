/**
 * What the dashboard reads from the wiki's pages beyond their text: each
 * page's one-line summary from `index.md`, the pages a page links to and
 * those linking to it, how kinds read, and `log.md`'s entries. Pure, so the
 * Wiki page and a wiki page's own page share it.
 */
import type { Domain } from "@upkeep/api";
import { wikiLinkPath } from "./markdown.ts";
import type { Kept } from "./ui.ts";

/**
 * The pages' titles by path, as `upkeep-markdown` reads a wiki page with,
 * kept while they're the same so a drawn page isn't drawn again.
 */
export const titlesOf = (
  kept: Kept<ReadonlyMap<string, string>>,
  pages: ReadonlyArray<Domain.WikiPage>,
) => {
  const titles = pages.map((page) => [page.path, page.title] as const);

  return kept.of(JSON.stringify(titles), () => new Map(titles));
};

/** The pages the wiki keeps for itself, which the tabs show rather than lists. */
export const ownPages: ReadonlySet<string> = new Set(["index", "log"]);

const kindLabels = new Map([
  ["spec", "Spec"],
  ["design-system", "Design system"],
  ["tool", "Tool"],
  ["docs", "Docs"],
  ["repo", "Repository"],
]);

/** A page's kind as it reads, such as `Design system`. */
export const kindLabel = (kind: string | null) =>
  kind === null ? "Page" : (kindLabels.get(kind) ?? kind);

/** The order source kinds show in, then any other kind by name. */
const kindOrder = ["spec", "design-system", "tool", "docs"];

export const byKind = (a: string, b: string) => {
  const rank = (kind: string) => {
    const index = kindOrder.indexOf(kind);

    return index === -1 ? kindOrder.length : index;
  };

  return rank(a) - rank(b) || a.localeCompare(b);
};

const wikiLinkPattern = /\[\[([^\]|\n]+)(?:\|[^\]\n]+)?\]\]/g;

/** The pages a page's text links to, by path. */
export const linksIn = (body: string): ReadonlySet<string> =>
  new Set(
    [...body.matchAll(wikiLinkPattern)].map((match) =>
      wikiLinkPath(match[1] ?? ""),
    ),
  );

/** The pages that link to `path`, leaving out the index and log, which link to every page. */
export const linkedFrom = (
  pages: ReadonlyArray<Domain.WikiPage>,
  path: string,
) =>
  pages
    .filter(
      (page) =>
        page.path !== path &&
        !ownPages.has(page.path) &&
        linksIn(page.body).has(path),
    )
    .toSorted((a, b) => a.title.localeCompare(b.title));

/**
 * Each page's one-line summary, from the index's `- [[path]]: summary`
 * lines, by path.
 */
export const summaries = (
  pages: ReadonlyArray<Domain.WikiPage>,
): ReadonlyMap<string, string> => {
  const index = pages.find((page) => page.path === "index");

  return new Map(
    [
      ...(index?.body ?? "").matchAll(
        /^\s*[-*]\s+\[\[([^\]|\n]+)(?:\|[^\]\n]+)?\]\]\s*[:–-]\s*(.+)$/gm,
      ),
    ].map((match) => [wikiLinkPath(match[1] ?? ""), (match[2] ?? "").trim()]),
  );
};

/**
 * A page's summary: its line in the index, or else the first paragraph of
 * its own `## Summary`, or empty.
 */
export const summaryOf = (
  page: Domain.WikiPage,
  known: ReadonlyMap<string, string>,
) =>
  known.get(page.path) ??
  /^## Summary\s*\n+([^\n]+)/m.exec(page.body)?.[1]?.trim() ??
  "";

/** One filing or lint pass in `log.md`. */
export interface LogEntry {
  /** The day, as `YYYY-MM-DD`, or empty when the heading has none. */
  readonly day: string;
  /** `ingest` or `lint`, or empty. */
  readonly type: string;
  readonly title: string;
  readonly body: string;
}

/**
 * The log's entries as written, oldest first, each from a
 * `## [YYYY-MM-DD] type | title` heading and the lines under it.
 */
export const logEntries = (body: string): ReadonlyArray<LogEntry> =>
  body
    .split(/^## /m)
    .slice(1)
    .map((section) => {
      const [heading = "", ...rest] = section.split("\n");

      const match = /^\[(\d{4}-\d{2}-\d{2})\]\s*([\w-]+)\s*\|\s*(.*)$/.exec(
        heading.trim(),
      );

      return {
        day: match?.[1] ?? "",
        type: match?.[2] ?? "",
        title: match?.[3]?.trim() ?? heading.trim(),
        body: rest.join("\n").trim(),
      };
    });
