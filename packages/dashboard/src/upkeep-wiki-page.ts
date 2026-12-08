/**
 * `upkeep-wiki-page`: one page of the wiki, as the Wiki shows it beside its
 * side view at `wiki/<path>`, such as `wiki/sources/wcag-2-2`. Where it sits
 * in the wiki, its title, then its details as properties: its kind, the day
 * it was checked, the source's own links, the repositories it touches and its
 * tags. Then its text, drawn as GitHub would with its `[[links]]` going to
 * each page here, and the pages that link to it. Each render fires
 * `headings` with the text's headings, for the side view's outline.
 */
import type { Domain } from "@upkeep/api";
import { Option, Schema } from "effect";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { wikiGroupHref, wikiHref, wikiPageHref } from "./hrefs.ts";
import { phBooks } from "./icons.ts";
import { empty, externalLink, repoLink, shared, time } from "./ui.ts";
import { type MarkdownHeading, UpkeepMarkdown } from "./upkeep-markdown.ts";
import { groupKey, groupsOf, kindLabel, linkedFrom } from "./wiki.ts";
import { shortDay, wikiRow, wikiRows, wikiRowStyles } from "./wiki-row.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "./upkeep-markdown.ts";

const decodeHeadings = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      text: Schema.String,
      level: Schema.Finite,
    }),
  ),
);

/** Headings as a `headings` event carries them. */
export const headingsOf = (event: Event): ReadonlyArray<MarkdownHeading> =>
  Option.getOrElse(
    decodeHeadings(event instanceof CustomEvent ? event.detail : null),
    () => [],
  );

export class UpkeepWikiPage extends LitElement {
  static override properties = {
    path: {},
    pages: { attribute: false },
    titles: { attribute: false },
    tracked: { attribute: false },
  };

  static override styles = [
    shared,
    wikiRowStyles,
    css`
      :host {
        max-width: 56rem;
      }

      .crumbs {
        margin: 0 0 var(--gw-space-2);
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }

      .crumbs a {
        color: inherit;
      }

      h1 {
        margin: 0 0 var(--gw-space-4);
        color: var(--gw-color-text-strong);
        font-size: var(--gw-font-size-2xl);
        line-height: 1.2;
      }

      .props {
        display: grid;
        grid-template-columns: max-content minmax(0, 1fr);
        gap: var(--gw-space-2) var(--gw-space-5);
        margin: 0 0 var(--gw-space-5);
        padding-bottom: var(--gw-space-4);
        border-bottom: var(--gw-border-width, 1px) solid
          var(--gw-color-border-quiet);
        font-size: var(--gw-font-size-s);
      }

      .props dt {
        color: var(--gw-color-text-secondary);
      }

      .props dd {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1) var(--gw-space-3);
        margin: 0;
        overflow-wrap: anywhere;
      }

      .linked {
        margin-top: var(--gw-space-6);
      }

      .linked h2 {
        margin: 0 0 var(--gw-space-2);
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
        font-weight: var(--gw-font-weight-strong);
        letter-spacing: 0.04em;
        text-transform: uppercase;
      }
    `,
  ];

  /** The page's path in the wiki, such as `sources/wcag-2-2`. */
  declare path: string;

  declare pages: ReadonlyArray<Domain.WikiPage>;

  /** The pages' titles by path, kept while they're the same, for `upkeep-markdown`. */
  declare titles: ReadonlyMap<string, string>;

  /** The tracked repositories, in lower case, so a repository links to its page. */
  declare tracked: ReadonlySet<string>;

  #markdown: UpkeepMarkdown | undefined;

  constructor() {
    super();
    this.path = "";
    this.pages = [];
    this.titles = new Map();
    this.tracked = new Set();
  }

  /** Scroll the text to one of its headings, by its id. */
  scrollToHeading(id: string) {
    this.#markdown?.scrollToHeading(id);
  }

  readonly #onHeadings = (event: Event) => {
    this.dispatchEvent(
      new CustomEvent<ReadonlyArray<MarkdownHeading>>("headings", {
        detail: headingsOf(event),
      }),
    );
  };

  /** A repository it touches: its wiki page when there is one, else its page in Upkeep. */
  #repo(repo: string) {
    const path = `repos/${repo}`;

    return path !== this.path && this.titles.has(path)
      ? html`<a href=${wikiPageHref(path)}>${repo}</a>`
      : repoLink(repo, this.tracked);
  }

  #props(page: Domain.WikiPage) {
    return html`<dl class="props">
      <dt>Kind</dt>
      <dd><gw-chip size="small">${kindLabel(page.kind)}</gw-chip></dd>
      ${
        page.checked === null
          ? nothing
          : html`<dt>Checked</dt>
              <dd>${shortDay(page.checked)} ${page.checked.slice(0, 4)}</dd>`
      }
      ${
        page.links.length === 0
          ? nothing
          : html`<dt>${page.links.length === 1 ? "Link" : "Links"}</dt>
              <dd>
                ${page.links.map((link) =>
                  externalLink(link, link.replace(/^https?:\/\//, "")),
                )}
              </dd>`
      }
      ${
        page.repos.length === 0
          ? nothing
          : html`<dt>${page.kind === "repo" ? "Repository" : "Touches"}</dt>
              <dd>${page.repos.map((repo) => this.#repo(repo))}</dd>`
      }
      ${
        page.tags.length === 0
          ? nothing
          : html`<dt>Tags</dt>
              <dd>
                ${page.tags.map((tag) => html`<gw-chip size="xs">${tag}</gw-chip>`)}
              </dd>`
      }
      <dt>Indexed</dt>
      <dd>${time(page.at)}</dd>
    </dl>`;
  }

  override render() {
    const page = this.pages.find((each) => each.path === this.path);

    if (page === undefined)
      return empty(phBooks, `The wiki has no ${this.path} page yet.`);

    const group = groupsOf(this.pages).find(
      (each) => each.key === groupKey(page),
    );

    const from = linkedFrom(this.pages, page.path);

    return html`<p class="crumbs">
        <a href=${wikiHref}>Wiki</a>${
          group === undefined
            ? nothing
            : html` / <a href=${wikiGroupHref(group.key)}>${group.label}</a>`
        }
      </p>
      <h1>${page.title}</h1>
      ${this.#props(page)}
      <upkeep-markdown
        .content=${page.body}
        .wikiPages=${this.titles}
        @headings=${this.#onHeadings}
        ${ref((element) => {
          this.#markdown =
            element instanceof UpkeepMarkdown ? element : undefined;
        })}
      ></upkeep-markdown>
      ${
        from.length === 0
          ? nothing
          : html`<section class="linked">
              <h2>Linked from</h2>
              ${wikiRows(from.map((each) => wikiRow(each, "")))}
            </section>`
      }`;
  }
}

customElements.define("upkeep-wiki-page", UpkeepWikiPage);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-wiki-page": UpkeepWikiPage;
  }
}
