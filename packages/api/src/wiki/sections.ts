/**
 * Where a page's headings are, shared by `parse` (an entry's decisions and
 * facts) and `rewrite` (replacing one entry), so both read a page's sections
 * the same way. Pure: lines in, positions out. Front matter and fenced code
 * hold no headings.
 */
import { named } from "./landing.ts";

export interface Heading {
  readonly level: number;
  readonly text: string;
  /** The heading's index in the page's lines. */
  readonly line: number;
}

const headingLine = /^(#{1,6})[ \t]+(.+?)[ \t]*$/;

/** The page's lines; joining them with `\n` gives the page back, byte for byte. */
export const linesOf = (markdown: string) => markdown.split("\n");

/** The index of the front matter's closing `---`, or -1 when the page has none. */
export const frontMatterEnd = (lines: ReadonlyArray<string>) => {
  if (lines[0]?.trimEnd() !== "---") return -1;

  for (let index = 1; index < lines.length; index++) {
    if (lines[index]?.trimEnd() === "---") return index;
  }

  return -1;
};

const fence = /^[ \t]*(```|~~~)/;

/** Whether each line is inside a fenced code block, or is its fence. */
export const fenced = (lines: ReadonlyArray<string>) => {
  const inside: Array<boolean> = [];
  let open = false;

  for (const line of lines) {
    if (fence.test(line)) {
      inside.push(true);
      open = !open;
    } else {
      inside.push(open);
    }
  }

  return inside;
};

/** Every heading outside front matter and fences, in order. */
export const headingsOf = (lines: ReadonlyArray<string>) => {
  const start = frontMatterEnd(lines) + 1;
  const inside = fenced(lines);
  const found: Array<Heading> = [];

  for (let line = start; line < lines.length; line++) {
    if (inside[line] === true) continue;

    const match = headingLine.exec((lines[line] ?? "").replace(/\r$/, ""));

    if (match?.[1] !== undefined && match[2] !== undefined)
      found.push({ level: match[1].length, text: match[2], line });
  }

  return found;
};

/** The line where the heading at `index` ends: the next heading of its level or higher, or the end. */
export const sectionEnd = (
  headings: ReadonlyArray<Heading>,
  index: number,
  total: number,
) => {
  const level = Math.min(headings[index]?.level ?? 3, 3);

  for (let next = index + 1; next < headings.length; next++) {
    const heading = headings[next];

    if (heading !== undefined && heading.level <= level) return heading.line;
  }

  return total;
};

/**
 * The `### <heading>` entry as the page holds it, without its trailing blank
 * lines, or undefined when the page has none. What a proposal's base hash is
 * taken of, so a blank line more or less doesn't make an entry look changed.
 */
export const entryText = (markdown: string, heading: string) => {
  const lines = linesOf(markdown);
  const headings = headingsOf(lines);
  const name = named(heading);

  const index = headings.findIndex(
    (found) => found.level === 3 && found.text === name,
  );

  const entry = headings[index];

  return entry === undefined
    ? undefined
    : lines
        .slice(entry.line, sectionEnd(headings, index, lines.length))
        .join("\n")
        .trimEnd();
};
