/**
 * Text written by someone else, made safe to put in the Inbox's markdown. A
 * GitHub comment, or what an agent wrote after reading one, must never open
 * a question card, a fold, a picture or a heading: everything goes on one
 * line, HTML and images are shown as text, and a `:::` is broken up.
 */
import { codeSpans } from "@upkeep/api/held/code-spans";

const wordJoiner = "\u2060";

export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** `:::` opens a card, so its colons are kept apart. */
const unfenced = (text: string) =>
  text.replaceAll(":::", `:${wordJoiner}:${wordJoiner}:`);

/** A line that starts a heading, quote, list, table or fence shows the mark instead. */
const unstarted = (text: string) =>
  text.replace(/^(?=[#>+\-=|]|~~~)/, "\\").replace(/^(\d+)([.)])/, "$1\\$2");

/** Someone else's words as literal text: nothing in them means anything. */
export const literal = (text: string) =>
  unstarted(
    unfenced(
      oneLine(text)
        .replace(/[\\`*_[\]]/g, "\\$&")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;"),
    ),
  );

// Backslashes first, so one already there can't undo the escapes that follow
const tame = (text: string) =>
  text
    .replaceAll("\\", "\\\\")
    .replaceAll("<", "&lt;")
    .replaceAll("![", "!\\[")
    .replaceAll("`", "\\`");

/** An agent's sentence: its code spans stay, and the rest can't start a card, fold, picture or heading. */
export const prose = (text: string) => {
  const flat = oneLine(text);
  let made = "";
  let read = 0;

  for (const match of flat.matchAll(codeSpans)) {
    made += tame(flat.slice(read, match.index)) + match[0];
    read = match.index + match[0].length;
  }

  return unstarted(unfenced(made + tame(flat.slice(read))));
};

/** A name, path or branch as a code span. */
export const code = (text: string) =>
  `\`${unfenced(oneLine(text).replaceAll("`", "'"))}\``;

/** A labelled link, or the label alone when the address isn't a plain https one. */
export const link = (label: string, url: string | undefined) =>
  url !== undefined && /^https:\/\/[^\s<>"`]+$/.test(url)
    ? `[${label}](${url.replaceAll("(", "%28").replaceAll(")", "%29")})`
    : label;

/** Cut to `max` characters at the end of a word, never inside one. */
export const clip = (text: string, max: number) => {
  if (text.length <= max) return text;

  const head = text.slice(0, max - 1);

  const at = /\s/.test(text.charAt(max - 1))
    ? head.length
    : head.lastIndexOf(" ");

  return `${(at > 0 ? head.slice(0, at) : head).trimEnd()}\u2026`;
};
