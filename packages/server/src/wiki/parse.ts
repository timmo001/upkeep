/**
 * A wiki page's Markdown, read into what the index keeps: its title, kind,
 * summary and the decisions it records, and the facts its briefs carry. Pure,
 * so the index, the brief and the property tests all read a page one way.
 *
 * An entry is a `###` section with a `Kind:` line in its first block
 * (`design decision, set by the user`, `fact`, `quirk`) and, for facts, a
 * `Says:` line. Only a `design decision` entry is a decision, and it's the
 * user's (`his`) only when the line says `set by` and isn't marked `proposed`
 * or `reported`.
 */
import type { Decision, PageKind } from "@upkeep/api/wiki/Schema";
import {
  fenced,
  frontMatterEnd,
  headingsOf,
  linesOf,
  sectionEnd,
} from "@upkeep/api/wiki/sections";

const summaryLength = 200;

/** The page kind its folder gives, or `interests` for a file of that name. */
export const kindOf = (path: string): PageKind => {
  if (path === "interests" || path.endsWith("/interests")) return "interests";

  const folder = path.split("/")[0];

  switch (folder) {
    case "repos":
      return "repo";
    case "sources":
      return "source";
    case "coordinators":
      return "coordinator";
    case "automations":
      return "automation";
    case "machines":
      return "machine";
    default:
      return "note";
  }
};

/** `owner/name` for a page under `repos/<owner>/<name>`, such as one of its topic pages. */
export const repoOf = (path: string) => {
  const parts = path.split("/");

  return parts[0] === "repos" &&
    parts[1] !== undefined &&
    parts[2] !== undefined &&
    parts[1] !== "" &&
    parts[2] !== ""
    ? `${parts[1]}/${parts[2]}`
    : undefined;
};

const isState = (parts: ReadonlyArray<string>) =>
  parts.length === 3 && parts[2] === "state";

/** `coordinators/<id>` and `machines/<id>`: the id after the folder; a coordinator's `state` page under it counts as its own. */
export const idOf = (path: string, folder: "coordinators" | "machines") => {
  const parts = path.split("/");

  const own =
    parts.length === 2 || (folder === "coordinators" && isState(parts));

  return own && parts[0] === folder && parts[1] !== "" ? parts[1] : undefined;
};

export interface Entry {
  readonly heading: string;
  /** The `Kind:` line's text, when the entry has one. */
  readonly kind: string | undefined;
  readonly says: string | undefined;
  /** The entry's lines after its heading and `Kind:` line, trimmed. */
  readonly body: string;
}

const kindLine = /^\s*(?:[-*]\s+)?Kind:\s*(.*?)\s*$/i;
const saysLine = /^\s*(?:[-*]\s+)?Says:\s*(.*?)\s*$/i;

/**
 * Where an entry's `Kind:` line is among its lines, or -1. It counts only in
 * the entry's first block, up to the first blank line after its first text,
 * and outside a fence: anything further down or fenced is what the entry says,
 * not what it is.
 */
const kindAt = (lines: ReadonlyArray<string>) => {
  const inside = fenced(lines);
  let text = false;

  for (let at = 0; at < lines.length; at++) {
    const line = lines[at] ?? "";

    if (line.trim() === "") {
      if (text) break;

      continue;
    }

    text = true;

    if (inside[at] !== true && kindLine.test(line)) return at;
  }

  return -1;
};

/** A decision's text with a `Kind:` line: the one it has, or one saying whether the user set it or an agent proposed it. */
export const withKind = (text: string, said: boolean) => {
  if (kindAt(linesOf(text)) >= 0) return text;

  const body = text.replace(/^(?:[ \t]*\r?\n)+/, "");
  const who = said ? "set by the user" : "proposed by an agent";

  // `Kind:` and `Says:` share a block; anything else starts its own
  return `Kind: design decision, ${who}${saysLine.test(linesOf(body)[0] ?? "") ? "\n" : "\n\n"}${body}`;
};

/** Every `###` entry in the page. */
export const entriesOf = (markdown: string): ReadonlyArray<Entry> => {
  const lines = linesOf(markdown);
  const headings = headingsOf(lines);

  return headings.flatMap((heading, index): ReadonlyArray<Entry> => {
    if (heading.level !== 3) return [];

    const own = lines.slice(
      heading.line + 1,
      sectionEnd(headings, index, lines.length),
    );

    const at = kindAt(own);
    const kind = at < 0 ? undefined : kindLine.exec(own[at] ?? "")?.[1];

    const says = own
      .map((line) => saysLine.exec(line)?.[1])
      .find((found) => found !== undefined);

    return [
      {
        heading: heading.text,
        kind,
        says,
        body: own
          .filter((_, line) => line !== at)
          .join("\n")
          .trim(),
      },
    ];
  });
};

const isDecision = (kind: string | undefined) =>
  kind?.toLowerCase().startsWith("design decision") === true;

/** His: it says `set by`, and isn't marked proposed or reported. */
const isHis = (kind: string) =>
  /\bset by\b/i.test(kind) && !/\b(?:proposed|reported)\b/i.test(kind);

/** The page's design decisions, each marked his or not. */
export const decisionsOf = (markdown: string): ReadonlyArray<Decision> =>
  entriesOf(markdown).flatMap((entry): ReadonlyArray<Decision> =>
    entry.kind !== undefined && isDecision(entry.kind)
      ? [
          {
            heading: entry.heading,
            text: entry.body,
            his: isHis(entry.kind),
          },
        ]
      : [],
  );

/** The page's fact and quirk entries, one line each, as a brief carries them. */
export const factsOf = (markdown: string) =>
  entriesOf(markdown)
    .filter((entry) => {
      const kind = entry.kind?.toLowerCase();

      return kind?.startsWith("fact") === true || kind?.startsWith("quirk");
    })
    .map((entry) =>
      entry.says === undefined || entry.says === ""
        ? entry.heading
        : `${entry.heading}: ${entry.says}`,
    )
    .join("\n");

const frontMatterTitle = (lines: ReadonlyArray<string>, end: number) => {
  for (let index = 1; index < end; index++) {
    const match = /^title:\s*(.*?)\s*$/i.exec(lines[index] ?? "");
    const title = match?.[1]?.replace(/^(["'])(.*)\1$/, "$2").trim();

    if (title !== undefined && title !== "") return title;
  }

  return undefined;
};

const fileName = (path: string) => path.split("/").at(-1) ?? path;

/** The first paragraph from `start`, skipping headings, blank lines and fences. */
const firstParagraph = (lines: ReadonlyArray<string>, start: number) => {
  const paragraph: Array<string> = [];
  let inFence = false;

  for (const raw of lines.slice(start)) {
    const line = raw.replace(/\r$/, "");

    if (/^[ \t]*(```|~~~)/.test(line)) {
      if (paragraph.length > 0) break;

      inFence = !inFence;
      continue;
    }

    if (inFence) continue;

    if (line.trim() === "" || /^#{1,6}[ \t]/.test(line)) {
      if (paragraph.length > 0) break;

      continue;
    }

    paragraph.push(line.trim());
  }

  return paragraph.join(" ").replaceAll(/\s+/g, " ").slice(0, summaryLength);
};

export interface Parsed {
  readonly title: string;
  readonly kind: PageKind;
  readonly summary: string;
  readonly decisions: ReadonlyArray<Decision>;
}

/** A page's index fields, from its path (without `.md`) and Markdown. */
export const parsePage = (path: string, markdown: string): Parsed => {
  const lines = linesOf(markdown);
  const end = frontMatterEnd(lines);
  const first = headingsOf(lines).find((heading) => heading.level === 1);

  return {
    title:
      (end > 0 ? frontMatterTitle(lines, end) : undefined) ??
      first?.text ??
      fileName(path),
    kind: kindOf(path),
    summary: firstParagraph(
      lines,
      first === undefined ? end + 1 : first.line + 1,
    ),
    decisions: decisionsOf(markdown),
  };
};
