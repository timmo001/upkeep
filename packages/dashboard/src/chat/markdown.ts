/**
 * A message's Markdown as HTML the chat can draw: `marked`, then `xss`, as
 * the shell's wiki sheet does. A fenced `mermaid` block and a fenced `diff`
 * or `patch` block come out as a `pre` marked `data-rich`, holding the source
 * text, which `rich.ts` turns into a drawing or a diff the first time one is
 * on screen, so neither library loads before a message needs it.
 */
import { Marked, Renderer } from "marked";
import * as xss from "xss";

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

const marked = new Marked({
  gfm: true,
  renderer: {
    tablecell(cell) {
      return Renderer.prototype.tablecell
        .call(this, cell)
        .replace(longWord, (found: string, tag?: string) =>
          tag === undefined ? `<span data-long>${found}</span>` : found,
        );
    },
    // Links leave for another tab without handing it this page, as Groundwork's gw-markdown does; "#" links stay
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const titled = title ? ` title="${escape(title)}"` : "";

      return href.startsWith("#")
        ? `<a href="${escape(href)}"${titled}>${text}</a>`
        : `<a href="${escape(href)}"${titled} target="_blank" rel="noopener noreferrer">${text}</a>`;
    },
    code({ text, lang }) {
      const kind = richKinds.get((lang ?? "").split(/\s+/)[0] ?? "");

      return kind === undefined
        ? false
        : `<pre data-rich="${kind}"><code>${escape(text)}</code></pre>`;
    },
  },
});

const filter = new xss.FilterXSS({
  whiteList: {
    ...xss.getDefaultWhiteList(),
    a: ["target", "href", "title", "rel"],
    ol: ["start"],
    pre: ["data-rich"],
    span: ["data-long"],
  },
  onTag: (tag, html) =>
    tag === "input" && taskBox.test(html) ? html : undefined,
});

export const renderMarkdown = (markdown: string): string =>
  filter.process(marked.parse(markdown, { async: false }));
