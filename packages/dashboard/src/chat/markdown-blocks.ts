/**
 * The two blocks a message can hold beside Markdown's own, as `marked`
 * extensions: a `:::tone` box and a `<details>` fold. Both hold Markdown of
 * their own, a marker inside a code block is code, and one not closed yet, as
 * while a reply streams, holds the rest.
 */
import type { MarkedExtension, Token } from "marked";

/** How deep boxes and folds draw inside one another; deeper ones stay text. */
const deepest = 8;

// A title is written `:::info Title` or, as Groundwork has it, `:::info[Title]`
const boxOpening =
  /^ {0,3}:::(success|warning|danger|info)(?:\[([^\]\n]*)\][ \t]*|[ \t]+([^\n]*))?(?:\n|$)/;

const foldOpening =
  /^ {0,3}<details(\s+open(?:="(?:open)?")?)?\s*>(?=[ \t]*(?:\n|<summary[\s>]|$))(?:\s*<summary\s*>([\s\S]*?)(?:<\/summary\s*>|$))?[ \t]*\n?/i;

const fence = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;

/** Calls `line` for each line of `source` outside a code fence, until it answers where the block ends. */
const scan = (
  source: string,
  line: (text: string, start: number, end: number) => number | undefined,
) => {
  let open = "";

  for (let start = 0; start < source.length;) {
    const found = source.indexOf("\n", start);
    const end = found === -1 ? source.length : found + 1;
    const text = source.slice(start, found === -1 ? end : found);
    const marks = fence.exec(text)?.[1];

    if (open !== "") {
      if (marks?.startsWith(open) === true && text.trim() === marks) open = "";
    } else if (marks !== undefined) {
      open = marks;
    } else {
      const done = line(text, start, end);

      if (done !== undefined) return { inner: start, after: done };
    }

    start = end;
  }
};

const boxEnd = (source: string) => {
  let depth = 0;

  return scan(source, (text, _start, end) => {
    if (/^ {0,3}:::[ \t]*$/.test(text)) {
      if (depth === 0) return end;

      depth -= 1;
    } else if (/^ {0,3}:::\S/.test(text)) depth += 1;

    return undefined;
  });
};

const foldEnd = (source: string) => {
  let depth = 0;
  let closing = 0;

  const found = scan(source, (text, start) => {
    // A tag written in a code span is text
    const bare = text.replace(/(`+)[\s\S]*?\1/g, (span) =>
      " ".repeat(span.length),
    );

    for (const tag of bare.matchAll(
      /<details(?=[\s>]|$)|<\/details[ \t]*>/gi,
    )) {
      if (tag[0][1] !== "/") depth += 1;
      else if (depth > 0) depth -= 1;
      else {
        closing = start + tag.index;

        return closing + tag[0].length;
      }
    }

    return undefined;
  });

  return found && { inner: closing, after: found.after };
};

/** A heading's words, as the plain text an attribute holds. */
const plain = (text: string) =>
  text
    .replace(/<\/?(?:b|i|em|strong|code|kbd)>/gi, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Text as HTML, leaving an entity already written as it is. */
export const escapeText = (text: string) =>
  text
    .replace(/&(?!(?:#\d{1,7}|#[xX][\da-fA-F]{1,6}|\w+);)/g, "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

let depth = 0;
let folds = 0;

/** Where a paragraph stops for a block, which past the deepest one none does. */
const startOf = (source: string, opening: RegExp) => {
  const found = depth < deepest ? opening.exec(source) : null;

  return found === null ? undefined : found.index + 1;
};

/** Numbers the folds of the next message from nothing, so each keeps its own state. */
export const newFolds = () => {
  depth = 0;
  folds = 0;
};

export const blocks: MarkedExtension = {
  extensions: [
    {
      name: "box",
      level: "block",
      start: (source) =>
        startOf(source, /\n {0,3}:::(?:success|warning|danger|info)\b/),
      tokenizer(source) {
        const opening = boxOpening.exec(source);

        if (opening === null || depth >= deepest) return undefined;

        const rest = source.slice(opening[0].length);
        const end = boxEnd(rest);
        const tokens: Array<Token> = [];

        depth += 1;
        this.lexer.blockTokens(
          end === undefined ? rest : rest.slice(0, end.inner),
          tokens,
        );
        depth -= 1;

        return {
          type: "box",
          raw: source.slice(0, opening[0].length + (end?.after ?? rest.length)),
          tone: opening[1],
          heading: plain(opening[2] ?? opening[3] ?? ""),
          tokens,
        };
      },
      renderer(token) {
        const heading = String(token["heading"]);

        const titled =
          heading === "" ? "" : ` heading="${escapeText(heading)}"`;

        // Part of the text, so `static`: a note, not an alert to announce
        return `<gw-alert static tone="${escapeText(String(token["tone"]))}"${titled}>\n${this.parser.parse(token.tokens ?? [])}</gw-alert>\n`;
      },
    },
    {
      name: "fold",
      level: "block",
      start: (source) => startOf(source, /\n {0,3}<details[\s>]/i),
      tokenizer(source) {
        const opening = foldOpening.exec(source);

        if (opening === null || depth >= deepest) return undefined;

        const rest = source.slice(opening[0].length);
        const end = foldEnd(rest);

        // The closing tag still on its way is not words
        const inner =
          end === undefined
            ? rest.replace(/<\/?[a-z]*$/i, "")
            : rest.slice(0, end.inner);

        const tokens: Array<Token> = [];

        depth += 1;
        this.lexer.blockTokens(inner, tokens);
        depth -= 1;

        const trailing = /^[ \t]*\n?/.exec(rest.slice(end?.after))?.[0] ?? "";

        return {
          type: "fold",
          raw: source.slice(
            0,
            opening[0].length +
              (end === undefined ? rest.length : end.after + trailing.length),
          ),
          open: opening[1] !== undefined,
          heading: plain(opening[2] ?? "") || "Details",
          tokens,
        };
      },
      renderer(token) {
        const number = folds++;
        const open = token["open"] === true ? " open" : "";

        return `<gw-expansion heading="${escapeText(String(token["heading"]))}" data-fold="${number}"${open}>\n${this.parser.parse(token.tokens ?? [])}</gw-expansion>\n`;
      },
    },
  ],
};
