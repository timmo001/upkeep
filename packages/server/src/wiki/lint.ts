/**
 * What a proposal's text has to be before the wiki takes it, as pure
 * functions so `Wiki.propose` and the property tests share them: the
 * vault's own markdownlint rules run in-process (about 2 ms a page), a text
 * long enough to say something, a new page with front matter, and for an
 * import the escaping of what it can't be refused for.
 *
 * The lint reads the vault's `.markdownlint-cli2.jsonc`, with comments and
 * trailing commas as that file has them, and runs on the page as the change
 * would leave it. Findings the page already had don't count: only a change
 * that makes the page worse is refused, as the landing's own check does.
 */
import { frontMatterEnd, linesOf } from "@upkeep/api/wiki/sections";
import { parse as parseJsonc } from "jsonc-parser";
import { lint } from "markdownlint/sync";
import type { Configuration } from "markdownlint";
import { Option, Schema } from "effect";
import { parse as parseYaml } from "yaml";
import type { Finding } from "./landing.ts";

/** A text under this many characters, not counting whitespace, is a stub whatever it says. */
export const shortest = 5;

/** A single word under this many characters isn't a change either: it's the front of one cut off ("Typ"). */
export const loneWord = 12;

const rules = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Unknown),
);

/** The `config` of a `.markdownlint-cli2.jsonc`: its rules, which is all a page's lint needs. */
export const configOf = (jsonc: string): Configuration => {
  const parsed: unknown = parseJsonc(jsonc, [], { allowTrailingComma: true });

  const file = rules(parsed);

  if (Option.isNone(file)) return {};

  return Option.getOrElse(rules(file.value.config), () => ({}));
};

/** The markdownlint findings of a page, each as a check would print it for `file`. */
export const lintPage = (
  file: string,
  markdown: string,
  config: Configuration,
): ReadonlyArray<Finding & { readonly line: number }> =>
  (lint({ strings: { page: markdown }, config }).page ?? []).map((found) => {
    const what = [
      found.ruleNames.slice(0, 2).join("/"),
      found.ruleDescription,
      ...(found.errorDetail === null ? [] : [`[${found.errorDetail}]`]),
      ...(found.errorContext === null ? [] : [`(${found.errorContext})`]),
    ].join(" ");

    return {
      file,
      what,
      text: `${file}:${found.lineNumber} ${what}`,
      line: found.lineNumber,
    };
  });

/** Why the text can't be a change, one reason a line: too short to say anything, or a new page that isn't one. */
export const textProblems = (
  kind: string,
  text: string,
): ReadonlyArray<string> => {
  const length = text.replaceAll(/\s+/g, "").length;
  const alone = !/\s/.test(text.trim());

  const short =
    length >= shortest && !(alone && length < loneWord)
      ? []
      : [
          length === 0
            ? "The text is empty"
            : `The text is ${alone ? "one word, " : ""}${length} ${length === 1 ? "character" : "characters"} (${JSON.stringify(text.trim())}), which reads as cut off: a change says more than that`,
        ];

  if (kind !== "new-page") return short;

  const lines = linesOf(text);
  const end = frontMatterEnd(lines);

  if (end < 1)
    return [
      ...short,
      "A new page starts with front matter between `---` lines",
    ];

  try {
    const data: unknown = parseYaml(lines.slice(1, end).join("\n"));

    if (Option.isNone(rules(data)))
      return [...short, "A new page's front matter has to be a YAML mapping"];
  } catch (cause) {
    return [
      ...short,
      `A new page's front matter isn't valid YAML: ${String(cause).split("\n")[0]}`,
    ];
  }

  return short;
};

const fence = /^[ \t]*(```|~~~)/;
const codeSpan = /(`+)[^\n]+?\1/g;

/** An HTML-looking tag, which the vault's lint reads as inline HTML (MD033). */
const tag = /<\/?[A-Za-z][A-Za-z0-9-]*(?:[ \t][^<>\n]*)?\/?>/g;

/** A URL that isn't a link or an autolink already (MD034). */
const bareUrl =
  /(?<![\w<"'=/`\]]|\]\()https?:\/\/[^\s<>`]*[^\s<>`.,;:!?'")\]]/g;

const escapedChunk = (chunk: string) =>
  chunk
    .replaceAll(bareUrl, (url) => `<${url}>`)
    .replaceAll(tag, (found) => `\`${found}\``);

const escapedLine = (line: string) => {
  let out = "";
  let last = 0;

  for (const span of line.matchAll(codeSpan)) {
    out += escapedChunk(line.slice(last, span.index)) + span[0];
    last = span.index + span[0].length;
  }

  return out + escapedChunk(line.slice(last));
};

/**
 * The text with its bare `<word>` tags put in code spans and its bare URLs
 * made autolinks, outside fenced code and existing code spans. What an
 * import does instead of being refused for them: an old note says
 * `<platform>` and means a placeholder.
 */
export const escaped = (text: string) => {
  let inside = false;

  return text
    .split("\n")
    .map((line) => {
      if (fence.test(line)) {
        inside = !inside;

        return line;
      }

      return inside ? line : escapedLine(line);
    })
    .join("\n");
};
