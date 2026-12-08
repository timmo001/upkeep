/**
 * GitHub-flavoured Markdown as GitHub draws it, for what people write on
 * GitHub, such as a pull request's description and its comments. Ported from
 * the Home Assistant frontend's markdown worker: `marked` with GFM, GitHub's
 * footnotes and heading ids, then the HTML filtered with `xss` to the tags
 * and attributes GitHub content uses, such as images, `<details>`, `<picture>`
 * and `align`. Ids get GitHub's `user-content-` prefix, so a link written for
 * GitHub works and can't clash with the page. A `mermaid` code block becomes
 * an `upkeep-mermaid` diagram. The wiki's own pages also read Obsidian's
 * `[[path]]` and `[[path|label]]` links, as links to the page in the
 * dashboard.
 */
import { Marked, Renderer, type TokenizerAndRendererExtension } from "marked";
import { wikiPageHref } from "./hrefs.ts";
import markedFootnote from "marked-footnote";
import { gfmHeadingId, resetHeadings } from "marked-gfm-heading-id";
import {
  escapeAttrValue,
  filterXSS,
  friendlyAttrValue,
  getDefaultWhiteList,
  type IWhiteList,
  safeAttrValue,
} from "xss";

/** What every id in rendered Markdown starts with, like on GitHub. */
export const userContentPrefix = "user-content-";

/** An id with GitHub's prefix, once. */
export const userContentId = (id: string) =>
  id.startsWith(userContentPrefix) ? id : `${userContentPrefix}${id}`;

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/**
 * A wikilink's page path as the wiki indexes it: the vault writes some from
 * its root, such as `wiki/README`, and some with `.md` or a `#heading`.
 */
export const wikiLinkPath = (target: string) =>
  target
    .trim()
    .replace(/#.*$/, "")
    .replace(/\.md$/, "")
    .replace(/^\/?wiki\//, "");

/** The wikilink a text starts with: what it's written as, its page and its label. */
const parseWikiLink = (source: string) => {
  const match = /^\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/.exec(source);

  if (match === null) return undefined;

  const target = match[1] ?? "";

  return {
    raw: match[0],
    path: wikiLinkPath(target),
    label: (match[2] ?? target).trim(),
  };
};

/** Obsidian's `[[path]]` and `[[path|label]]`, as links within the dashboard. */
const wikiLink: TokenizerAndRendererExtension = {
  name: "wikiLink",
  level: "inline",
  start: (source) => {
    const index = source.indexOf("[[");

    return index === -1 ? undefined : index;
  },
  tokenizer(source) {
    const link = parseWikiLink(source);

    return link === undefined ? undefined : { type: "wikiLink", raw: link.raw };
  },
  renderer(token) {
    const link = parseWikiLink(token.raw);

    // xss keeps a relative link only when it starts ./ or ../
    return link === undefined
      ? escapeHtml(token.raw)
      : `<a href="./${escapeHtml(wikiPageHref(link.path))}">${escapeHtml(link.label)}</a>`;
  },
};

/** A Markdown reader with GitHub's flavour, plus any extensions given. */
const markedWith = (
  ...extensions: ReadonlyArray<TokenizerAndRendererExtension>
) =>
  new Marked(
    {
      gfm: true,
      renderer: {
        // A table in a block, as `overflow` doesn't apply to a table itself
        table(...args) {
          return `<div class="table">${new Renderer().table.apply(this, args)}</div>`;
        },
        // xss drops the language class, so a diagram gets a tag of its own;
        // false leaves every other code block to the default renderer
        code({ text, lang }) {
          if (lang?.match(/^\S*/)?.[0].toLowerCase() !== "mermaid")
            return false;

          return `<div><upkeep-mermaid>${text
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;")}</upkeep-mermaid></div>`;
        },
      },
      extensions: [...extensions],
    },
    gfmHeadingId({ prefix: userContentPrefix }),
    markedFootnote({
      prefixId: `${userContentPrefix}fn-`,
      description: "Footnotes",
      backRefLabel: "Back to reference {0}",
      // [1] like on GitHub, so references side by side don't read as 12
      refMarkers: true,
      sectionClass: "",
      headingClass: "",
    }),
  );

const marked = markedWith();

const wikiMarked = markedWith(wikiLink);

/** An attribute's value as the browser reads it. */
const decodeAttribute = (value: string) =>
  friendlyAttrValue(value).replaceAll("&amp;", "&");

/** A checked value written back so the browser reads what was checked. */
const attribute = (name: string, decoded: string) =>
  `${name}="${escapeAttrValue(decoded.replaceAll("&", "&amp;"))}"`;

const cssFilter = { process: (css: string) => css };

/**
 * xss only checks the protocol of `src` and `href`, so every address in a
 * `srcset` is checked the same way; the attribute to draw, or "" to drop it.
 */
const sanitizeSrcset = (value: string) => {
  const decoded = decodeAttribute(value);

  const allowed = decoded
    .split(/[\s,]+/)
    .every(
      (part) =>
        part === "" ||
        /^\d+(?:\.\d+)?[wx]$/.test(part) ||
        (friendlyAttrValue(part) === part &&
          safeAttrValue("img", "src", part, cssFilter) !== ""),
    );

  return allowed ? attribute("srcset", decoded) : "";
};

const defaults = getDefaultWhiteList();

/** READMEs and descriptions centre logos and badges with `align`. */
const withAlign = (tag: string) => [...(defaults[tag] ?? []), "align"];

const whiteList: IWhiteList = {
  ...defaults,
  ...Object.fromEntries(
    ["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "img"].map((tag) => [
      tag,
      withAlign(tag),
    ]),
  ),
  div: [...withAlign("div"), "class"],
  table: [...(defaults["table"] ?? []), "role"],
  input: ["type", "disabled", "checked"],
  picture: [],
  source: ["src", "srcset", "sizes", "media", "type"],
  "upkeep-mermaid": [],
};

/**
 * GitHub-flavoured Markdown as safe HTML, reading the wiki's `[[links]]` too
 * when `wiki` is set.
 */
export const renderMarkdown = (content: string, wiki = false) => {
  // Heading ids count up within one render, so each starts afresh
  resetHeadings();

  return filterXSS(
    (wiki ? wikiMarked : marked).parse(content, { async: false }),
    {
      whiteList,
      onTagAttr: (tag, name, value) => {
        // Only Markdown's own task list checkboxes
        if (tag === "input") {
          return (name === "type" && value === "checkbox") ||
            name === "checked" ||
            name === "disabled"
            ? undefined
            : "";
        }

        // Only the table's own wrapper keeps a class
        if (tag === "div" && name === "class") {
          return value === "table" ? 'class="table"' : "";
        }

        if (tag === "source" && name === "srcset") return sanitizeSrcset(value);

        // Ids keep the prefix, which a raw id or <a name> gets too
        if (name === "id" || (tag === "a" && name === "name")) {
          const id = decodeAttribute(value).trim();

          return id !== "" && !/\s/.test(id)
            ? attribute("id", userContentId(id))
            : "";
        }

        // What the footnotes write, for the styles and screen readers
        if (tag === "section" && name === "data-footnotes") {
          return "data-footnotes";
        }

        if (
          tag === "a" &&
          (name === "aria-describedby" || name === "aria-label")
        ) {
          return attribute(name, decodeAttribute(value));
        }

        return undefined;
      },
    },
  );
};
