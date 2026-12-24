/**
 * A message's Markdown as HTML the chat can draw: `marked`, then `xss`. Raw
 * HTML in a message shows as its source, so only what `marked` and the blocks
 * of `markdown-blocks.ts` make can become an element, and `xss` lets through
 * only those. A fenced `mermaid` block and a fenced `diff` or `patch` block
 * come out as a `pre` marked `data-rich`, holding the source text, which
 * `rich.ts` turns into a drawing or a diff the first time one is on screen, so
 * neither library loads before a message needs it. A path the server says it
 * kept a copy of comes out as that file's `data-kept` id, which only its
 * `media` can put there.
 */
import { RequestFileId } from "@upkeep/api/files";
import type { MessageMedia } from "@upkeep/api/sessions/Schema";
import { Schema } from "effect";
import { Marked, Renderer } from "marked";
import * as xss from "xss";
import { blocks, escapeText, newFolds } from "./markdown-blocks.ts";
import { fileRef, keptLink, loads, picture } from "./markdown-media.ts";

const isFileId = Schema.is(RequestFileId);

const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const richKinds = new Map<string, "mermaid" | "diff">([
  ["mermaid", "mermaid"],
  ["diff", "diff"],
  ["patch", "diff"],
]);

// A cell's words stay whole, so a very long one is marked to wrap instead
const longWord = /(<[^>]*>)|[^\s<>]{40,}/g;

// A task list's own box, which can't be pressed: the only input let through
const taskBox = /^<input (?:checked="" )?disabled="" type="checkbox">$/;

/** Where a link may go; anything else is only its words. `//site` isn't one. */
// A browser reads `\` as `/`, so `/\site` is `//site`
const linkable = /^(?:https?:\/\/|mailto:|tel:|#|\/(?![/\\])|\.{1,2}\/)/;

// A scheme reads the same in any case, but `xss` knows only small letters
const lowerScheme = (href: string) =>
  href.replace(/^[a-z][a-z\d+.-]*:/i, (scheme) => scheme.toLowerCase());

let linked = 0;

/** What became of each file the message being made points at, by its path as written. */
let kept = new Map<string, MessageMedia>();

const marked = new Marked(
  {
    gfm: true,
    walkTokens: (token) => {
      // Inside raw HTML `marked` leaves text unescaped
      if (token.type === "text") token["escaped"] = false;
    },
    renderer: {
      html({ text, block }) {
        if (/^\s*<!--(?:(?!-->)[\s\S])*-->\s*$/.test(text)) return "";

        return block
          ? `<p data-raw>${escape(text.trimEnd())}</p>\n`
          : escape(text);
      },
      tablecell(cell) {
        return Renderer.prototype.tablecell
          .call(this, cell)
          .replace(longWord, (found: string, tag?: string) =>
            tag === undefined ? `<span data-long>${found}</span>` : found,
          );
      },
      // Links leave for another tab without handing it this page, as Groundwork's gw-markdown does; "#" links stay
      link({ href, title, tokens, text: written }) {
        const media = kept.get(href);
        const file = media?.status === "kept" ? media.file : undefined;

        // A picture that links to itself is the picture alone
        if (
          file !== undefined &&
          tokens.length === 1 &&
          tokens[0]?.type === "image" &&
          tokens[0]["href"] === href
        )
          return this.parser.parseInline(tokens);

        linked += 1;
        const text = this.parser.parseInline(tokens);
        linked -= 1;

        if (file !== undefined) return keptLink(file, text);

        if (/^file:/i.test(href)) return fileRef(href, written, text);

        const to = lowerScheme(href);

        if (!linkable.test(to)) return text;

        const titled = title ? ` title="${escapeText(title)}"` : "";

        return to.startsWith("#")
          ? `<a href="${escape(to)}"${titled}>${text}</a>`
          : `<a href="${escape(to)}"${titled} target="_blank" rel="noopener noreferrer">${text}</a>`;
      },
      image({ href, title, text, tokens }) {
        // The text renderer gives raw HTML back as it was written
        const alt = escapeText(
          tokens
            ? this.parser.parseInline(tokens, this.parser.textRenderer)
            : text,
        );

        return picture({
          href: lowerScheme(href),
          title,
          alt,
          linked: linked > 0,
          media: kept.get(href),
        });
      },
      code({ text, lang }) {
        const kind = richKinds.get((lang ?? "").split(/\s+/)[0] ?? "");

        return kind === undefined
          ? false
          : `<pre data-rich="${kind}"><code>${escape(text)}</code></pre>`;
      },
    },
  },
  blocks,
);

const filter = new xss.FilterXSS({
  whiteList: {
    a: ["href", "title", "target", "rel"],
    blockquote: [],
    br: [],
    code: ["class"],
    del: [],
    em: [],
    "gw-alert": ["static", "tone", "heading"],
    "gw-expansion": ["heading", "data-fold", "open"],
    h1: [],
    h2: [],
    h3: [],
    h4: [],
    h5: [],
    h6: [],
    hr: [],
    img: ["src", "alt", "title", "loading", "data-kept"],
    button: ["data-kept"],
    "gw-button": ["data-kept"],
    li: [],
    ol: ["start"],
    p: ["data-raw"],
    pre: ["data-rich"],
    span: [
      "data-long",
      "data-file-ref",
      "data-aside",
      "data-local-media",
      "title",
    ],
    strong: [],
    table: [],
    tbody: [],
    td: ["align"],
    th: ["align"],
    thead: [],
    tr: [],
    ul: [],
  },
  onTag: (tag, html) =>
    tag === "input" && taskBox.test(html) ? html : undefined,
  safeAttrValue: (tag, name, value, css) => {
    if (name === "href" && !linkable.test(value)) return "";

    if (name === "src" && !loads(value)) return "";

    if (name === "data-kept" && !isFileId(value)) return "";

    return xss.safeAttrValue(tag, name, value, css);
  },
});

export const renderMarkdown = (
  markdown: string,
  media: ReadonlyArray<MessageMedia> = [],
): string => {
  newFolds();
  linked = 0;
  kept = new Map(media.map((each) => [each.path, each]));

  try {
    return filter.process(marked.parse(markdown, { async: false }));
  } catch {
    // Nested too deeply to read as Markdown: its words, as written
    return `<p data-raw>${escape(markdown)}</p>`;
  }
};
