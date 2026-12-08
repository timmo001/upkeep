/**
 * What the dashboard reads from the wiki's pages beyond their text: the
 * groups the side view lists them in, which pages sit under another as its
 * topics, each page's one-line summary from `index.md` or its own Summary,
 * the pages a page links to and those linking to it, what a repository uses
 * and what uses a source, the gaps marked `> [!TODO]`, how kinds read and
 * their icons, `log.md`'s entries, and the pages a search jumps to. Pure, so
 * the Wiki's views and a page's own view share it.
 */
import type { Domain } from "@upkeep/api";
import {
  phBookBookmark,
  phBooks,
  phCompass,
  phCpu,
  phFolder,
  phPackage,
  phPalette,
  phStack,
  phWrench,
} from "./icons.ts";
import { wikiLinkPath } from "./markdown.ts";
import type { Kept } from "./ui.ts";

/**
 * The page a topic page sits under: the nearest page its path is inside,
 * such as `repos/timmo001/upkeep` for `repos/timmo001/upkeep/architecture`,
 * or undefined for a page of its own.
 */
export const parentOf = (path: string, paths: ReadonlySet<string>) => {
  const parts = path.split("/");
  // A repository's own page is three deep, a source's two
  const top = parts[0] === "repos" ? 3 : 2;

  for (let end = parts.length - 1; end >= top; end--) {
    const candidate = parts.slice(0, end).join("/");

    if (paths.has(candidate)) return candidate;
  }

  return undefined;
};

/**
 * The pages' titles by path, as `upkeep-markdown` reads a wiki page with,
 * kept while they're the same so a drawn page isn't drawn again. A topic
 * page reads with its parent's title, as its own names only the topic.
 */
export const titlesOf = (
  kept: Kept<ReadonlyMap<string, string>>,
  pages: ReadonlyArray<Domain.WikiPage>,
) => {
  const byPath = new Map(pages.map((page) => [page.path, page]));
  const paths = new Set(byPath.keys());

  const titles = pages.map((page) => {
    const parent = byPath.get(parentOf(page.path, paths) ?? "");

    return [
      page.path,
      parent === undefined ? page.title : `${parent.title}: ${page.title}`,
    ] as const;
  });

  return kept.of(JSON.stringify(titles), () => new Map(titles));
};

/** The pages the wiki keeps for itself, which its views show rather than list. */
export const ownPages: ReadonlySet<string> = new Set(["index", "log"]);

interface Kind {
  readonly label: string;
  /** How a group of the kind reads, such as Libraries. */
  readonly group: string;
  readonly icon: string;
}

/** Every kind a page can be, in the order their groups show. */
const kinds = new Map<string, Kind>([
  ["library", { label: "Library", group: "Libraries", icon: phPackage }],
  ["platform", { label: "Platform", group: "Platforms", icon: phStack }],
  [
    "spec",
    { label: "Spec", group: "Specs and standards", icon: phBookBookmark },
  ],
  [
    "design-system",
    { label: "Design system", group: "Design systems", icon: phPalette },
  ],
  ["tool", { label: "Tool", group: "Tools", icon: phWrench }],
  ["device", { label: "Device", group: "Devices", icon: phCpu }],
  ["topic", { label: "Topic", group: "Topics", icon: phCompass }],
  ["docs", { label: "Docs", group: "Docs", icon: phBooks }],
  ["repo", { label: "Repository", group: "Repositories", icon: phFolder }],
]);

/** A page's kind as it reads, such as `Design system`. */
export const kindLabel = (kind: string | null) =>
  kind === null ? "Page" : (kinds.get(kind)?.label ?? kind);

/** How a group of one kind reads, such as Libraries. */
export const kindGroupLabel = (kind: string) =>
  kinds.get(kind)?.group ?? kindLabel(kind);

/** The order source kinds show in, then any other kind by name. */
const kindOrder = [...kinds.keys()];

export const byKind = (a: string, b: string) => {
  const rank = (kind: string) => {
    const index = kindOrder.indexOf(kind);

    return index === -1 ? kindOrder.length : index;
  };

  return rank(a) - rank(b) || a.localeCompare(b);
};

/** The icon a page's kind shows with. */
export const kindIcon = (kind: string | null) =>
  kinds.get(kind ?? "")?.icon ?? phBooks;

/** The topic pages directly under a page, by title. */
export const topicsOf = (
  pages: ReadonlyArray<Domain.WikiPage>,
  path: string,
) => {
  const paths = new Set(pages.map((page) => page.path));

  return pages
    .filter((page) => parentOf(page.path, paths) === path)
    .toSorted((a, b) => a.title.localeCompare(b.title));
};

/** A page's parents, outermost first, as its breadcrumbs list them. */
export const lineageOf = (
  pages: ReadonlyArray<Domain.WikiPage>,
  path: string,
): ReadonlyArray<Domain.WikiPage> => {
  const byPath = new Map(pages.map((page) => [page.path, page]));
  const paths = new Set(byPath.keys());
  const lineage: Array<Domain.WikiPage> = [];

  for (
    let parent = parentOf(path, paths);
    parent !== undefined;
    parent = parentOf(parent, paths)
  ) {
    const page = byPath.get(parent);

    if (page !== undefined) lineage.unshift(page);
  }

  return lineage;
};

/**
 * A group of pages the side view lists: one owner's repositories, the
 * sources of one kind, or the rest. `key` is its address under `wiki/`,
 * such as `owner/timmo001` or `kind/library`.
 */
export interface WikiGroup {
  readonly key: string;
  readonly label: string;
  readonly icon: string;
  readonly section: "repos" | "sources" | "other";
  /** Its pages of their own, without the topic pages under them. */
  readonly pages: ReadonlyArray<Domain.WikiPage>;
}

/** The group a page belongs in, by its key. */
export const groupKey = (page: Domain.WikiPage) => {
  if (page.path.startsWith("sources/")) return `kind/${page.kind ?? "other"}`;

  const owner = /^repos\/([^/]+)\//.exec(page.path)?.[1];

  return owner === undefined ? "other" : `owner/${owner}`;
};

/**
 * Every page of its own but the index and log in its group: repositories by
 * owner, then sources by kind in the kinds' order, then the rest, each
 * group's pages by title. Topic pages sit under their parent instead.
 */
export const groupsOf = (
  pages: ReadonlyArray<Domain.WikiPage>,
): ReadonlyArray<WikiGroup> => {
  const paths = new Set(pages.map((page) => page.path));

  const listed = pages
    .filter(
      (page) =>
        !ownPages.has(page.path) && parentOf(page.path, paths) === undefined,
    )
    .toSorted((a, b) => a.title.localeCompare(b.title));

  const rank = { repos: 0, sources: 1, other: 2 } as const;

  const group = (
    key: string,
    grouped: ReadonlyArray<Domain.WikiPage>,
  ): WikiGroup => {
    const name = key.slice(key.indexOf("/") + 1);

    if (key.startsWith("kind/")) {
      return {
        key,
        label: kindGroupLabel(name),
        icon: kindIcon(name),
        section: "sources",
        pages: grouped,
      };
    }

    if (key.startsWith("owner/")) {
      return {
        key,
        label: name,
        icon: phFolder,
        section: "repos",
        pages: grouped,
      };
    }

    return {
      key,
      label: "Other pages",
      icon: phBooks,
      section: "other",
      pages: grouped,
    };
  };

  return [...Map.groupBy(listed, groupKey)]
    .map(([key, grouped]) => group(key, grouped))
    .toSorted(
      (a, b) =>
        rank[a.section] - rank[b.section] ||
        (a.section === "sources"
          ? byKind(a.key.slice(5), b.key.slice(5))
          : a.label.localeCompare(b.label)),
    );
};

/** Whether a page is a repository's own page, rather than a topic under one. */
export const isRepoPage = (page: Domain.WikiPage) =>
  page.kind === "repo" && page.path.split("/").length === 3;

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

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A page's `## name` section, without its heading, or undefined. */
const sectionOf = (body: string, name: string) => {
  const start = new RegExp(`^## ${escaped(name)}[ \\t]*$`, "m").exec(body);

  if (start === null) return undefined;

  const rest = body.slice(start.index + start[0].length);
  const end = /^## /m.exec(rest);

  return end === null ? rest : rest.slice(0, end.index);
};

/** A page's text without its `## name` section, for a view that shows it another way. */
export const withoutSection = (body: string, name: string) => {
  const section = sectionOf(body, name);

  return section === undefined
    ? body
    : body.replace(`## ${name}${section}`, "").replace(/\n{3,}/g, "\n\n");
};

/** One source a repository uses, from its Uses section. */
export interface Use {
  readonly path: string;
  /** How it uses it. */
  readonly line: string;
}

/** The sources a repository's page lists under Uses, as `- [[path]]: how`. */
export const usesOf = (page: Domain.WikiPage): ReadonlyArray<Use> =>
  [
    ...(sectionOf(page.body, "Uses") ?? "").matchAll(
      /^\s*[-*]\s+\[\[([^\]|\n]+)(?:\|[^\]\n]+)?\]\]\s*[:–-]?\s*(.*)$/gm,
    ),
  ].map((match) => ({
    path: wikiLinkPath(match[1] ?? ""),
    line: (match[2] ?? "").trim(),
  }));

/**
 * The repositories a source is used by: those its page names and those whose
 * pages link to it, by `owner/name`, sorted.
 */
export const usedBy = (
  pages: ReadonlyArray<Domain.WikiPage>,
  page: Domain.WikiPage,
): ReadonlyArray<string> =>
  [
    ...new Set([
      ...page.repos,
      ...pages.flatMap((each) =>
        isRepoPage(each) && linksIn(each.body).has(page.path)
          ? [each.path.slice("repos/".length)]
          : [],
      ),
    ]),
  ].toSorted((a, b) => a.localeCompare(b));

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

/** The first paragraph of a page's own Summary, unless it's still a gap, or empty. */
export const ledeOf = (page: Domain.WikiPage) => {
  const first = (sectionOf(page.body, "Summary") ?? "")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");

  return first === undefined || first.startsWith(">") ? "" : first;
};

/**
 * A page's text without the lede its view shows above it, and without its
 * Summary heading when nothing else is under it.
 */
export const withoutLede = (body: string, lede: string) => {
  const section = sectionOf(body, "Summary");

  if (lede === "" || section === undefined) return body;

  const rest = section.replace(lede, "");

  return body
    .replace(
      `## Summary${section}`,
      rest.trim() === "" ? "" : `## Summary${rest}`,
    )
    .replace(/^\n+/, "")
    .replace(/\n{3,}/g, "\n\n");
};

/**
 * A page's summary: the first paragraph of its own `## Summary`, or else its
 * line in the index, or empty.
 */
export const summaryOf = (
  page: Domain.WikiPage,
  known: ReadonlyMap<string, string>,
) => {
  const lede = ledeOf(page);

  return lede === "" ? (known.get(page.path) ?? "") : lede;
};

/** Something a page should say but doesn't know yet, from a `> [!TODO]`. */
export interface Gap {
  readonly page: Domain.WikiPage;
  /** The section it's in, such as Open questions, or empty. */
  readonly section: string;
  readonly text: string;
}

/** A page's gaps, in the order it has them. */
export const gapsIn = (page: Domain.WikiPage): ReadonlyArray<Gap> => {
  const gaps: Array<Gap> = [];
  const lines = page.body.split("\n");
  let section = "";

  for (const [index, line] of lines.entries()) {
    const heading = /^##\s+(.+)$/.exec(line);

    if (heading !== null) section = (heading[1] ?? "").trim();

    const gap = /^>\s*\[!TODO\]\s*(.*)$/i.exec(line);

    if (gap === null) continue;

    // The quote's further lines say the rest of it
    const more: Array<string> = [];

    for (const next of lines.slice(index + 1)) {
      if (!/^>\s?\S/.test(next) || /^>\s*\[!/.test(next)) break;

      more.push(next.replace(/^>\s?/, ""));
    }

    gaps.push({
      page,
      section,
      text: [gap[1] ?? "", ...more].join(" ").trim(),
    });
  }

  return gaps;
};

/** Every page's gaps, the pages with most first, each page's in order. */
export const gapsOf = (
  pages: ReadonlyArray<Domain.WikiPage>,
): ReadonlyArray<ReadonlyArray<Gap>> =>
  pages
    .flatMap((page) => {
      const gaps = ownPages.has(page.path) ? [] : gapsIn(page);

      return gaps.length === 0 ? [] : [gaps];
    })
    .toSorted(
      (a, b) =>
        b.length - a.length ||
        (a[0]?.page.title ?? "").localeCompare(b[0]?.page.title ?? ""),
    );

/**
 * The pages a search jumps to by name: those whose title, path or tags hold
 * every word, a title starting with the search first, then one holding it.
 */
export const jumpTo = (
  pages: ReadonlyArray<Domain.WikiPage>,
  query: string,
  limit = 6,
) => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const whole = query.trim().toLowerCase();

  if (words.length === 0) return [];

  const rank = (page: Domain.WikiPage) => {
    const title = page.title.toLowerCase();

    if (title.startsWith(whole)) return 0;

    return title.includes(whole) ? 1 : 2;
  };

  return pages
    .filter((page) => !ownPages.has(page.path))
    .filter((page) => {
      const haystack = [page.title, page.path, ...page.tags]
        .join(" ")
        .toLowerCase();

      return words.every((word) => haystack.includes(word));
    })
    .toSorted(
      (a, b) =>
        rank(a) - rank(b) ||
        a.title.length - b.title.length ||
        a.title.localeCompare(b.title),
    )
    .slice(0, limit);
};

/** One filing, survey or lint pass in `log.md`. */
export interface LogEntry {
  /** The day, as `YYYY-MM-DD`, or empty when the heading has none. */
  readonly day: string;
  /** `ingest`, `survey` or `lint`, or empty. */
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
