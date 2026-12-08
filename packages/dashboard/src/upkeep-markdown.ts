/**
 * `upkeep-markdown`: what someone wrote on GitHub, drawn as GitHub draws it,
 * from {@link renderMarkdown}. Like the Home Assistant frontend's markdown
 * element, it opens other sites' links in a new tab, turns GitHub's
 * `> [!NOTE]` alerts into alert boxes, and the wiki's `> [!TODO]` gaps
 * into boxes of their own, scrolls to a `#` link in the content
 * itself, as the browser can't in a shadow root, and loads the diagram
 * element only when there's a diagram. Given the wiki's pages, it reads a
 * wiki page: `[[links]]` go to each page in the dashboard, by its title when
 * the link names none, and one to a page the wiki doesn't have yet shows as
 * plain text. Each render fires
 * `headings` with the content's headings, for a page's outline.
 */
import { css, html, LitElement, type PropertyValues } from "lit";
import { ref } from "lit/directives/ref.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import {
  renderMarkdown,
  userContentId,
  userContentPrefix,
} from "./markdown.ts";

/**
 * GitHub's alert types, as `> [!NOTE]` opens them, and their titles, plus the
 * wiki's `> [!TODO]`, a gap it doesn't know the answer to yet.
 */
const alerts = new Map([
  ["note", "Note"],
  ["tip", "Tip"],
  ["important", "Important"],
  ["warning", "Warning"],
  ["caution", "Caution"],
  ["todo", "To fill in"],
]);

const alertPattern = /^\s*\[!(note|tip|important|warning|caution|todo)\]\s*/i;

/** A heading in the content, as `headings` lists them. */
export interface MarkdownHeading {
  readonly id: string;
  readonly text: string;
  readonly level: number;
}

/** The wiki page a dashboard link opens, by the link as written, if any. */
const linkedWikiPage = (written: string) => {
  const href = written.replace(/^\.\//, "");

  if (href === "wiki") return "index";

  if (href === "wiki/log") return "log";

  if (!href.startsWith("wiki/")) return undefined;

  try {
    return decodeURIComponent(href.slice("wiki/".length));
  } catch {
    return undefined;
  }
};

export class UpkeepMarkdown extends LitElement {
  static override properties = { content: {}, wikiPages: { attribute: false } };

  static override styles = css`
    /* Lines drawn from the text's own colour, so they show on any theme */
    :host {
      --rule: color-mix(in srgb, currentColor 22%, transparent);
      --rule-quiet: color-mix(in srgb, currentColor 12%, transparent);

      display: block;
      overflow-wrap: anywhere;
      line-height: 1.6;
    }

    :host > :first-child,
    .body > :first-child {
      margin-top: 0;
    }

    .body > :last-child {
      margin-bottom: 0;
    }

    h1,
    h2,
    h3,
    h4,
    h5,
    h6 {
      margin: 1.25em 0 0.5em;
      color: var(--gw-color-text-strong);
      font-weight: 600;
      line-height: 1.25;
    }

    h1,
    h2 {
      padding-bottom: 0.3em;
      border-bottom: 1px solid var(--rule-quiet);
    }

    h1 {
      font-size: 1.6em;
    }

    h2 {
      font-size: 1.35em;
    }

    h3 {
      font-size: 1.15em;
    }

    h4,
    h5,
    h6 {
      font-size: 1em;
    }

    p,
    ul,
    ol,
    blockquote,
    pre,
    details,
    .table,
    .alert {
      margin: 0 0 1em;
    }

    ul,
    ol {
      padding-left: 2em;
    }

    li + li {
      margin-top: 0.25em;
    }

    /* Task lists, as GitHub draws them */
    li:has(> input[type="checkbox"]) {
      list-style: none;
    }

    li > input[type="checkbox"] {
      margin: 0 0.35em 0 -1.4em;
      vertical-align: middle;
    }

    a {
      color: light-dark(#0969da, #4493f8);
    }

    img {
      max-width: 100%;
      height: auto;
      border-radius: 6px;
    }

    code,
    kbd,
    pre {
      font-family: var(--gw-font-mono);
      font-size: 0.875em;
    }

    code {
      padding: 0.15em 0.35em;
      border-radius: 6px;
      background: color-mix(in srgb, currentColor 10%, transparent);
    }

    kbd {
      padding: 0.1em 0.35em;
      border: 1px solid var(--rule);
      border-radius: 6px;
      box-shadow: inset 0 -1px 0 var(--rule);
    }

    pre {
      overflow: auto;
      padding: 1em;
      border-radius: 6px;
      background: color-mix(in srgb, currentColor 6%, transparent);
      line-height: 1.45;
    }

    pre code {
      padding: 0;
      background: none;
      font-size: 1em;
    }

    blockquote {
      padding: 0 1em;
      border-left: 0.25em solid var(--rule);
      color: var(--gw-color-text-secondary);
    }

    hr {
      height: 0.25em;
      margin: 1.5em 0;
      border: 0;
      background: var(--rule-quiet);
    }

    .table {
      overflow: auto;
    }

    table {
      border-collapse: collapse;
    }

    th,
    td {
      padding: 0.4em 0.8em;
      border: 1px solid var(--rule);
    }

    th {
      font-weight: 600;
    }

    tr:nth-child(2n) td {
      background: color-mix(in srgb, currentColor 4%, transparent);
    }

    details > summary {
      cursor: pointer;
    }

    /* GitHub's alerts, in GitHub's colours */
    .alert {
      padding: 0.5em 1em;
      border-left: 0.25em solid var(--alert);
    }

    .alert > :last-child {
      margin-bottom: 0;
    }

    .alert-title {
      margin: 0 0 0.25em;
      color: var(--alert);
      font-weight: 600;
    }

    .alert-note {
      --alert: light-dark(#0969da, #4493f8);
    }

    .alert-tip {
      --alert: light-dark(#1a7f37, #3fb950);
    }

    .alert-important {
      --alert: light-dark(#8250df, #ab7df8);
    }

    .alert-warning {
      --alert: light-dark(#9a6700, #d29922);
    }

    .alert-caution {
      --alert: light-dark(#d1242f, #f85149);
    }

    /* A gap in the wiki, dashed as it's still open */
    .alert-todo {
      --alert: var(--gw-color-warning);

      border-left-style: dashed;
      border-radius: 0 6px 6px 0;
      background: var(--gw-color-fill-warning-quiet);
      color: var(--gw-color-text-primary);
    }

    /* Footnotes, smaller, under a rule, as on GitHub */
    section[data-footnotes] {
      padding-top: 0.5em;
      border-top: 1px solid var(--rule-quiet);
      color: var(--gw-color-text-secondary);
      font-size: 0.875em;
    }

    sup a {
      text-decoration: none;
    }

    /* A wikilink to a page the wiki doesn't have yet */
    .missing {
      color: var(--gw-color-text-secondary);
      text-decoration: underline dotted;
      cursor: help;
    }
  `;

  /** The Markdown, as written on GitHub. */
  declare content: string;

  /**
   * The wiki's pages' titles by path, for content that's a wiki page;
   * undefined reads it as GitHub would, without `[[links]]`.
   */
  declare wikiPages: ReadonlyMap<string, string> | undefined;

  /** The drawn content. */
  #body: HTMLElement | undefined;

  constructor() {
    super();
    this.content = "";
    this.wikiPages = undefined;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.renderRoot.addEventListener("click", this.#anchorClick);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.renderRoot.removeEventListener("click", this.#anchorClick);
  }

  override updated(changed: PropertyValues<this>) {
    if (changed.has("content") || changed.has("wikiPages")) this.#settle();
  }

  /** Scroll to one of the content's headings, by its id. */
  scrollToHeading(id: string) {
    this.#body
      ?.querySelector(`[id="${CSS.escape(id)}"]`)
      ?.scrollIntoView({ block: "start" });
  }

  /**
   * What the HTML alone can't do: open other sites in a new tab, load
   * images lazily, draw GitHub's alerts, and load diagrams when there are any.
   */
  #settle() {
    const body = this.#body;

    if (body === undefined) return;

    const pages = this.wikiPages;

    for (const link of body.querySelectorAll("a")) {
      const page = linkedWikiPage(link.getAttribute("href") ?? "");
      const title = page === undefined ? undefined : pages?.get(page);

      if (pages !== undefined && page !== undefined && title === undefined) {
        const missing = document.createElement("span");

        missing.className = "missing";
        missing.title = `The wiki has no ${page} page yet`;
        missing.append(...link.childNodes);
        link.replaceWith(missing);
      } else if (title !== undefined && link.textContent === page) {
        // A bare [[path]] reads as the page's title
        link.textContent = title;
      } else if (link.host !== location.host) {
        link.target = "_blank";
        link.rel = "noreferrer noopener";
      }
    }

    for (const image of body.querySelectorAll("img")) image.loading = "lazy";

    for (const quote of body.querySelectorAll("blockquote")) {
      const first = quote.firstElementChild;
      const text = first?.firstChild;
      const match = text?.textContent?.match(alertPattern);
      const type = match?.[1]?.toLowerCase();

      if (
        first === null ||
        text == null ||
        match == null ||
        type === undefined
      ) {
        continue;
      }

      text.textContent = (text.textContent ?? "").slice(match[0].length);

      const alert = document.createElement("div");

      alert.className = `alert alert-${type}`;

      const title = document.createElement("p");

      title.className = "alert-title";
      title.textContent = alerts.get(type) ?? type;

      alert.append(title, ...quote.childNodes);
      quote.replaceWith(alert);
    }

    if (body.querySelector("upkeep-mermaid") !== null) {
      void import("./upkeep-mermaid.ts");
    }

    this.dispatchEvent(
      new CustomEvent<ReadonlyArray<MarkdownHeading>>("headings", {
        detail: [...body.querySelectorAll("h1, h2, h3")].map((heading) => ({
          id: heading.id,
          text: heading.textContent?.trim() ?? "",
          level: Number(heading.tagName.slice(1)),
        })),
      }),
    );
  }

  /** Scroll to a `#` link in the content, as GitHub's ids have a prefix. */
  readonly #anchorClick = (event: Event) => {
    if (!(event instanceof MouseEvent)) return;

    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey
    ) {
      return;
    }

    const anchor = event
      .composedPath()
      .find((node) => node instanceof HTMLAnchorElement);

    const href = anchor?.getAttribute("href") ?? "";

    if (!href.startsWith("#") || href.length === 1) return;

    const fragment = href.slice(1);

    const decoded = (() => {
      try {
        return decodeURIComponent(fragment);
      } catch {
        return fragment;
      }
    })();

    const target = [fragment, decoded, decoded.toLowerCase()]
      .flatMap((id) => [userContentId(id), `${userContentPrefix}${id}`])
      .map((id) => this.#body?.querySelector(`[id="${CSS.escape(id)}"]`))
      .find((found) => found !== null);

    if (target == null) return;

    event.preventDefault();
    target.scrollIntoView({ block: "start" });
  };

  override render() {
    return html`<div
      class="body"
      ${ref((element) => {
        this.#body = element instanceof HTMLElement ? element : undefined;
      })}
    >
      ${unsafeHTML(renderMarkdown(this.content, this.wikiPages !== undefined))}
    </div>`;
  }
}

customElements.define("upkeep-markdown", UpkeepMarkdown);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-markdown": UpkeepMarkdown;
  }
}
