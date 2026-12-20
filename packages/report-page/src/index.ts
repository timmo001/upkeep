/**
 * The one report renderer: a report's Markdown as one self-contained
 * Groundwork page, for every report Upkeep makes (the Daily summary, Decision
 * check, Wiki check, landing reports, catch-ups and Try it). There is no
 * second renderer, and it's pure: the same report gives the same page, byte
 * for byte, with no clock and no network fetch at view time.
 */
import { raw, reportPage } from "@timmo001/groundwork-pages";
import { reportAssets } from "@timmo001/groundwork-pages/assets" with { type: "macro" };
import type { Output } from "@upkeep/api/steps";
import { Marked } from "marked";
import * as xss from "xss";

/** What the page is made from: a `Report` output without the tag, so a bare one works. */
export type Report = Pick<
  Extract<Output, { readonly _tag: "Report" }>,
  "id" | "title" | "markdown" | "link"
>;

// Bundled when Upkeep is built, so the compiled binary carries the page's CSS and script
const assets = await reportAssets();

const marked = new Marked({ gfm: true });

/** The only tags a report keeps, each with the attributes it may carry. */
const allowList: xss.IWhiteList = {
  a: ["href", "title"],
  blockquote: [],
  br: [],
  code: [],
  del: [],
  details: ["open"],
  em: [],
  h1: [],
  h2: [],
  h3: [],
  h4: [],
  h5: [],
  h6: [],
  hr: [],
  img: ["src", "alt", "title", "width", "height"],
  input: ["type", "checked", "disabled"],
  ins: [],
  kbd: [],
  li: [],
  mark: [],
  ol: ["start"],
  p: [],
  pre: [],
  s: [],
  small: [],
  strong: [],
  sub: [],
  summary: [],
  sup: [],
  table: [],
  tbody: [],
  td: ["align", "colspan", "rowspan"],
  tfoot: [],
  th: ["align", "colspan", "rowspan"],
  thead: [],
  tr: [],
  u: [],
  ul: [],
};

const linkSchemes = new Set(["http", "https", "mailto", "tel"]);

/**
 * A link or picture address: relative ones stay relative, and an absolute
 * one needs a scheme a page can safely follow (a picture may also be a
 * `data:image/` one). Control characters are dropped before the scheme is
 * read, as a browser does, so `java\tscript:` is still caught.
 */
const safeAddress = (tag: string, value: string) => {
  const address = xss.friendlyAttrValue(value).trim();

  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(
    address.replaceAll(/[\p{Cc}\s]/gu, ""),
  )?.[1];

  if (scheme === undefined) return xss.escapeAttrValue(address);

  const allowed =
    linkSchemes.has(scheme.toLowerCase()) ||
    (tag === "img" && /^data:image\//i.test(address));

  return allowed ? xss.escapeAttrValue(address) : "";
};

const filter = new xss.FilterXSS({
  allowList,
  stripIgnoreTag: true,
  stripIgnoreTagBody: ["script", "style"],
  safeAttrValue: (tag, name, value, cssFilter) =>
    name === "href" || name === "src"
      ? safeAddress(tag, value)
      : xss.safeAttrValue(tag, name, value, cssFilter),
  // Only a task list's checkbox is an input a report may have
  onTagAttr: (tag, name, value) =>
    tag === "input" && name === "type" && value !== "checkbox" ? "" : undefined,
});

const style = `
.upkeep-report {
  max-width: 72ch;
  overflow-wrap: anywhere;
}

.upkeep-report > :first-child {
  margin-top: 0;
}

.upkeep-report h1,
.upkeep-report h2,
.upkeep-report h3,
.upkeep-report h4,
.upkeep-report h5,
.upkeep-report h6 {
  margin: var(--gw-space-6) 0 var(--gw-space-2);
  color: var(--gw-color-text-strong);
  font-weight: var(--gw-font-weight-strong);
  line-height: 1.25;
}

.upkeep-report h1 { font-size: var(--gw-font-size-xl); }
.upkeep-report h2 { font-size: var(--gw-font-size-l); }
.upkeep-report h3,
.upkeep-report h4,
.upkeep-report h5,
.upkeep-report h6 { font-size: var(--gw-font-size-m); }

.upkeep-report p,
.upkeep-report ul,
.upkeep-report ol,
.upkeep-report blockquote,
.upkeep-report pre,
.upkeep-report table,
.upkeep-report details {
  margin: 0 0 var(--gw-space-4);
}

.upkeep-report ul,
.upkeep-report ol {
  padding-inline-start: var(--gw-space-6);
}

.upkeep-report img {
  max-width: 100%;
  height: auto;
  border-radius: var(--gw-radius-xs);
}

.upkeep-report blockquote {
  padding-inline-start: var(--gw-space-4);
  border-inline-start: 3px solid var(--gw-color-border-quiet);
  color: var(--gw-color-text-secondary);
}

.upkeep-report pre {
  overflow-x: auto;
  padding: var(--gw-space-3) var(--gw-space-4);
  border-radius: var(--gw-radius-panel);
  background: var(--gw-color-fill-neutral-resting);
}

.upkeep-report pre code {
  padding: 0;
  background: none;
}

.upkeep-report table {
  display: block;
  max-width: 100%;
  overflow-x: auto;
  border-collapse: collapse;
}

.upkeep-report th,
.upkeep-report td {
  padding: var(--gw-space-2) var(--gw-space-3);
  border: 1px solid var(--gw-color-border-quiet);
  text-align: start;
  /* A cell keeps its words whole, so a wide table scrolls in its own box instead of breaking them */
  overflow-wrap: normal;
}

.upkeep-report th {
  background: var(--gw-color-surface-raised);
  font-weight: var(--gw-font-weight-strong);
}

.upkeep-report details {
  padding: var(--gw-space-2) var(--gw-space-4);
  border: 1px solid var(--gw-color-border-quiet);
  border-radius: var(--gw-radius-panel);
}

.upkeep-report summary {
  cursor: pointer;
  font-weight: var(--gw-font-weight-strong);
}
`;

/** A report as one self-contained HTML page. */
export const render = (report: Report) =>
  reportPage({
    title: report.title,
    lang: "en-GB",
    brand: "Upkeep",
    storageKey: "upkeep-report:theme",
    assets,
    body: [
      raw(`<style>${style}</style>`),
      raw(
        `<div class="upkeep-report">${filter.process(marked.parse(report.markdown, { async: false }))}</div>`,
      ),
    ],
  });
