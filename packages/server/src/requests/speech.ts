/**
 * A reply's words as a speaker says them and a phone shows them: no Markdown,
 * addresses, tables, code or folded detail. The rules of the Home Assistant
 * integration's `speech.py`, with the reply's boxes and folds.
 */
import { pictureTypes, type RequestFile, videoTypes } from "@upkeep/api/files";

/** The line an agent puts between the spoken answer and the full one. */
const marker = /^\[?full answer\]?:?$/i;
const fence = /^\s*(```|~~~)/;

/** A box or a fold, as `:::name Title`, and the `:::` that ends it. */
const container = /^\s*:::\s*([\w-]*)\s*(.*)$/;
const folded = new Set(["details", "fold"]);
const row = /^\s*\|/;
const divider = /^(?=.*\|)(?=.*-)[\s|:-]+$/;
const rule = /^\s*([-*_])(\s*\1){2,}\s*$/;
const heading = /^\s*#{1,6}\s+/;
const quote = /^\s*(>\s?)+/;
const item = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/;
const definition = /^\s*\[[^\]]+\]:\s*\S/;

/** `(address)`, which may hold a pair of brackets of its own. */
const target = String.raw`\((?:[^()]|\([^()]*\))*\)`;

// A label may hold a pair of square brackets. Stopping at any other keeps one
// from searching the same words as the next
const label = String.raw`(?:[^\[\]]|\[[^\[\]]*\])`;
const image = new RegExp(String.raw`!\[(${label}*)\]${target}`, "g");

const link = new RegExp(
  String.raw`\[(${label}+)\](?:${target}|\[[^\]]*\])`,
  "g",
);

// Brackets count as the address's own only in pairs, and it ends before a full stop
const address =
  /<?\b(?:https?:\/\/|www\.|mailto:)(?:\([^\s<>()]*\)|[^\s<>()])*(?:\([^\s<>()]*\)|[^\s<>().,;:!?\]'"])>?/g;

const tag = /<!--.*?-->|<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi;
const code = /`([^`]*)`/g;

const emphasis = [
  // A mark that can only open ends the search for an earlier one's closer
  /(\*\*|__)(?=\S)((?:(?!(?<=\s)\1(?=\S)).)+?)(?<=\S)\1/g,
  /()(?<![\w*])\*(?=\S)((?:(?!(?<=\s)\*(?=\S)|(?<![\w*])\*(?=\w)).)+?)(?<=\S)\*(?![\w*])/g,
  /()(?<!\w)_(?=\S)((?:(?!(?<=\s)_(?=\S)|(?<!\w)_(?=\w)).)+?)(?<=\S)_(?!\w)/g,
  /(~~)(.+?)~~/g,
];

const punctuated = /[.!?:;,]$/;

const inline = (text: string) =>
  emphasis
    .reduce(
      (words, each) => words.replace(each, "$2"),
      text
        .replace(image, "$1")
        .replace(link, "$1")
        .replace(address, "the link")
        .replace(tag, " ")
        .replace(code, "$1"),
    )
    .replace(/\\([\\`*_{}[\]()#+.!|>~-])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();

/** A fold opened and closed on one line, the innermost first. */
const inlineDetails = /<details\b[^>]*>(?:(?!<details\b).)*?<\/details>/gi;

const unfolded = (line: string): string => {
  const rest = line.replace(inlineDetails, "");

  return rest === line ? line : unfolded(rest);
};

/** The words of some Markdown, which may be none. */
export const cleaned = (markdown: string) => {
  const lines = markdown.split("\n");
  const said: Array<string> = [];
  // The boxes and folds the line is inside
  const open: Array<string> = [];
  let inCode = false;
  let inTable = false;
  let details = 0;

  for (const [at, full] of lines.entries()) {
    if (fence.test(full)) {
      inCode = !inCode;
      continue;
    }

    if (inCode) continue;

    const whole = unfolded(full);
    const ends = whole.split(/<\/details>/i);

    // Unfolded, what's left is the ends of earlier folds, then the starts of
    // ones that go on: the words between them are outside
    const [line = ""] = (
      details === 0 ? whole : ends.slice(details).join(" ")
    ).split(/<details\b/i);

    const cut = details > 0 || /<details\b/i.test(whole);

    details =
      Math.max(0, details - (ends.length - 1)) +
      (whole.split(/<details\b/i).length - 1);

    if (cut && line.trim() === "") continue;

    const boxed = container.exec(line);

    if (boxed !== null) {
      const [, name = "", title = ""] = boxed;

      if (name === "") open.pop();
      else {
        open.push(name.toLowerCase());

        const words = inline(title);

        if (words !== "" && !open.some((each) => folded.has(each)))
          said.push(punctuated.test(words) ? words : `${words}.`);
      }

      continue;
    }

    if (open.some((each) => folded.has(each))) continue;

    // A table, with or without pipes at its edges
    inTable = inTable ? line.includes("|") : divider.test(line);

    if (
      inTable ||
      row.test(line) ||
      (line.includes("|") && divider.test(lines[at + 1] ?? "")) ||
      rule.test(line) ||
      definition.test(line)
    )
      continue;

    // Headings and list items read as sentences of their own
    const sentence = heading.test(line) || item.test(line);

    const words = inline(
      line.replace(heading, "").replace(quote, "").replace(item, ""),
    );

    if (marker.test(words)) break;

    if (words !== "")
      said.push(sentence && !punctuated.test(words) ? `${words}.` : words);
  }

  return said.join("\n");
};

/** What to say of a reply that's nothing but what it shows. */
const sent = (markdown: string, files: ReadonlyArray<RequestFile>) => {
  const shown = [...markdown.matchAll(image)].map(([found]) =>
    /\.(mp4|webm|mov|m4v)\b/i.test(found) ? "video" : "picture",
  );

  const kinds = [
    ...shown,
    ...files.map((file) =>
      videoTypes.has(file.mime)
        ? "video"
        : pictureTypes.has(file.mime)
          ? "picture"
          : "file",
    ),
  ];

  const named = ["picture", "video", "file"].flatMap((kind) => {
    const count = kinds.filter((each) => each === kind).length;

    return count === 0 ? [] : [count === 1 ? `a ${kind}` : `${kind}s`];
  });

  const last = named.pop();

  if (last === undefined) return "I've sent the answer to your chat.";

  return named.length === 0
    ? `I've sent ${last}.`
    : `I've sent ${named.join(", ")} and ${last}.`;
};

/** A reply in plain words: its spoken version when it has one that says anything, else its text's. */
export const plainWords = (reply: {
  readonly text: string;
  readonly spoken?: string | undefined;
  readonly files?: ReadonlyArray<RequestFile>;
}) => {
  const given = cleaned(reply.spoken ?? "");

  if (given !== "") return given;

  // Pictures and nothing else aren't read by their captions
  return cleaned(reply.text.replace(image, "")) === ""
    ? sent(reply.text, reply.files ?? [])
    : cleaned(reply.text);
};
