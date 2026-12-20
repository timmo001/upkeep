/**
 * Rewriting a wiki page to say what's true now. A change replaces its entry
 * (a `###` section) or, with no heading, the page's body after its title; it
 * never stacks history, which is git's. Everything else in the page stays
 * byte for byte, and applying the same text twice gives the same page.
 */
import { frontMatterEnd, headingsOf, linesOf, sectionEnd } from "./sections.ts";

/** The text without leading blank lines or trailing space. */
const clean = (text: string) => text.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();

/** A proposal's heading as the entry it names: without its `#`s and space. */
export const named = (heading: string) =>
  heading.replace(/^#+[ \t]*/, "").trim();

/** The page with `text` as its `### <heading>` entry, or as its body when there's no heading. */
export const rewrite = (
  markdown: string,
  heading: string | undefined,
  text: string,
): string => {
  const body = clean(text);
  const lines = linesOf(markdown);

  if (heading === undefined) {
    const title = headingsOf(lines).find((found) => found.level === 1);
    const end = frontMatterEnd(lines);

    const prefix = (
      title === undefined
        ? lines.slice(0, end + 1)
        : lines.slice(0, title.line + 1)
    ).join("\n");

    if (prefix === "") return body === "" ? "" : `${body}\n`;

    return body === "" ? `${prefix}\n` : `${prefix}\n\n${body}\n`;
  }

  const name = named(heading);
  const headings = headingsOf(lines);

  const index = headings.findIndex(
    (found) => found.level === 3 && found.text === name,
  );

  const entry = headings[index];

  const section = [
    `### ${name}`,
    ...(body === "" ? [] : ["", ...body.split("\n")]),
    "",
  ];

  if (entry === undefined) {
    const separated = markdown === "" || markdown.endsWith("\n\n");
    const ended = markdown === "" || markdown.endsWith("\n");

    return `${markdown}${ended ? "" : "\n"}${separated ? "" : "\n"}${section.join("\n")}`;
  }

  return [
    ...lines.slice(0, entry.line),
    ...section,
    ...lines.slice(sectionEnd(headings, index, lines.length)),
  ].join("\n");
};
