/**
 * The line a new page brings to the vault's `index.md`, as pure functions so
 * `Wiki.propose`, landing and the property tests share them: what makes a
 * line the page's own, whether the index lists a page already (as the vault's
 * check reads it), and putting the line in place: under the `##` section of
 * the page's first path segment, in sorted place among its siblings, and
 * under the entry of its parent page when the index lists one.
 */
import { linesOf } from "@upkeep/api/wiki/sections";

const listItem = /^([ \t]*)- (.*)$/;
const wikilink = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/;
const markdownLink = /\[([^\]]+)\]\(/;

/** The first path segment's section heading: `sources/hex` goes under `## Sources`. */
const sectionName = (path: string) => (path.split("/")[0] ?? "").toLowerCase();

/** Why the line can't be the page's index line, one reason each. */
export const lineProblems = (path: string, line: string) => {
  const problems: Array<string> = [];

  if (/[\r\n]/.test(line.trim()))
    problems.push("indexLine is one line: a single list item");

  if (!line.trim().startsWith("- "))
    problems.push("indexLine starts with `- `, as an index list item does");

  const link = wikilink.exec(line);

  if (link?.[1]?.trim() !== path)
    problems.push(`indexLine names the page first, as [[${path}]]`);

  return problems;
};

/** Whether the index lists the page, as the vault's check reads it: `[[path]]` or `[[path|text]]`. */
export const listed = (index: string, path: string) =>
  index.includes(`[[${path}]]`) || index.includes(`[[${path}|`);

interface Entry {
  readonly at: number;
  readonly indent: number;
  readonly path: string | undefined;
  readonly key: string;
}

const entryAt = (
  text: string,
  at: number,
  first: string,
): Entry | undefined => {
  const item = listItem.exec(text);

  if (item === null) return undefined;

  const indent = (item[1] ?? "").length;
  const body = item[2] ?? "";
  const link = wikilink.exec(body)?.[1]?.trim();

  const key = (
    link === undefined
      ? (markdownLink.exec(body)?.[1] ?? body)
      : link.startsWith(`${first}/`)
        ? link.slice(first.length + 1)
        : link
  ).toLowerCase();

  return { at, indent, path: link, key };
};

/**
 * The index with the line added, or `undefined` when it has no `##` section
 * for the page. The line goes under the page's parent entry when the section
 * lists one (the longest listed path the page is inside), else at the top
 * level of the section, before the first sibling that sorts after it, or at
 * the end.
 */
export const withLine = (index: string, path: string, line: string) => {
  const lines = linesOf(index);
  const first = sectionName(path);

  const start = lines.findIndex(
    (each) =>
      /^##[ \t]+/.test(each) && each.slice(2).trim().toLowerCase() === first,
  );

  if (start < 0) return undefined;

  const after = lines.findIndex(
    (each, at) => at > start && /^##?[ \t]+/.test(each),
  );

  const end = after < 0 ? lines.length : after;

  const entries = lines.flatMap((text, at) =>
    at > start && at < end ? (entryAt(text, at, first) ?? []) : [],
  );

  const parent = entries
    .filter(
      (each) => each.path !== undefined && path.startsWith(`${each.path}/`),
    )
    .toSorted((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0))[0];

  const level = parent === undefined ? 0 : parent.indent + 2;

  // The parent's block: every line after it indented deeper, up to the next
  // entry at its own level or above, or the section's end
  const stop =
    parent === undefined
      ? -1
      : lines.findIndex(
          (text, at) =>
            at > parent.at &&
            at < end &&
            text.trim() !== "" &&
            (listItem.exec(text)?.[1]?.length ?? 0) <= parent.indent,
        );

  const blockEnd = stop < 0 ? end : stop;

  const siblings = entries.filter(
    (each) =>
      each.indent === level &&
      (parent === undefined || (each.at > parent.at && each.at < blockEnd)),
  );

  const key = (
    path.startsWith(`${first}/`) ? path.slice(first.length + 1) : path
  ).toLowerCase();

  const next = siblings.find((each) => each.key > key);

  const text = `${" ".repeat(level)}${line.trim()}`;

  if (next !== undefined)
    return [...lines.slice(0, next.at), text, ...lines.slice(next.at)].join(
      "\n",
    );

  // After the last line with content in the block, ahead of any blank line before the next section
  let last = blockEnd - 1;

  while (last > start && (lines[last] ?? "").trim() === "") last--;

  if (last === start) {
    const gap = (lines[start + 1] ?? "").trim() === "";

    return gap
      ? [...lines.slice(0, start + 2), text, ...lines.slice(start + 2)].join(
          "\n",
        )
      : [
          ...lines.slice(0, start + 1),
          "",
          text,
          "",
          ...lines.slice(start + 1),
        ].join("\n");
  }

  return [...lines.slice(0, last + 1), text, ...lines.slice(last + 1)].join(
    "\n",
  );
};
