/**
 * `upkeep-wiki-page`: one page of the wiki, as the Wiki shows it beside its
 * side view at `wiki/<path>`, such as `wiki/repos/timmo001/upkeep`. Where it
 * sits in the wiki, its title with how many gaps it has left, the first line
 * of its Summary, then its details as properties: its kind, its links, the
 * repository on GitHub and in Upkeep, the repositories using a source, its
 * topic pages, the day it was checked and its tags. A repository's page shows
 * what it uses as cards by kind, each going to that source's page. Then its
 * text, drawn as GitHub would with its `[[links]]` going to each page here
 * and its gaps as boxes, and the pages that link to it. Each render fires
 * `headings` with the text's headings, for the side view's outline.
 */
import type { Domain } from "@upkeep/api";
import { Option, Schema } from "effect";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import {
  wikiGapsHref,
  wikiGroupHref,
  wikiHref,
  wikiPageHref,
} from "./hrefs.ts";
import { phBooks } from "./icons.ts";
import { empty, externalLink, icon, repoLink, shared, time } from "./ui.ts";
import { type MarkdownHeading, UpkeepMarkdown } from "./upkeep-markdown.ts";
import {
  byKind,
  gapsIn,
  groupKey,
  groupsOf,
  isRepoPage,
  kindGroupLabel,
  kindIcon,
  kindLabel,
  ledeOf,
  lineageOf,
  linkedFrom,
  topicsOf,
  type Use,
  usedBy,
  usesOf,
  withoutLede,
  withoutSection,
} from "./wiki.ts";
import {
  inline,
  shortDay,
  wikiRow,
  wikiRows,
  wikiRowStyles,
} from "./wiki-row.ts";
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
        display: block;
        max-width: 60rem;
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
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-3);
        align-items: center;
        margin: 0 0 var(--gw-space-2);
        color: var(--gw-color-text-strong);
        font-size: var(--gw-font-size-2xl);
        line-height: 1.2;
      }

      h1 .icon {
        width: 1.5rem;
        height: 1.5rem;
        color: var(--gw-color-text-secondary);
      }

      .lede {
        margin: 0 0 var(--gw-space-4);
        font-size: var(--gw-font-size-l);
        line-height: 1.5;
      }

      .lede code {
        padding: 0.1em 0.3em;
        border-radius: 4px;
        background: color-mix(in srgb, currentColor 10%, transparent);
        font-size: 0.875em;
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

      .label {
        margin: var(--gw-space-4) 0 var(--gw-space-2);
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
        font-weight: var(--gw-font-weight-strong);
        letter-spacing: 0.04em;
        text-transform: uppercase;
      }

      .uses {
        margin-bottom: var(--gw-space-6);
      }

      .use-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr));
        gap: var(--gw-space-2);
      }

      .use {
        display: flex;
        gap: var(--gw-space-2);
        align-items: flex-start;
        padding: var(--gw-space-2) var(--gw-space-3);
        border: var(--gw-border-width, 1px) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-m);
        background: var(--gw-color-surface-raised);
        color: inherit;
        font-size: var(--gw-font-size-s);
        text-decoration: none;
      }

      a.use:hover {
        background: var(--gw-color-fill-neutral-hovered);
      }

      a.use:focus-visible {
        outline: var(--gw-focus-width) solid var(--gw-color-focus);
        outline-offset: var(--gw-focus-offset);
      }

      .use .icon {
        flex: none;
        margin-top: 0.15rem;
        color: var(--gw-color-text-secondary);
      }

      .use-title {
        display: block;
        color: var(--gw-color-text-strong);
        font-weight: var(--gw-font-weight-strong);
      }

      .use-line {
        display: block;
        color: var(--gw-color-text-secondary);
      }

      .use.missing {
        border-style: dashed;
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

  /** A repository: its wiki page when there is one, else its page in Upkeep. */
  #repo(repo: string) {
    const path = `repos/${repo}`;

    return path !== this.path && this.titles.has(path)
      ? html`<a href=${wikiPageHref(path)}>${repo}</a>`
      : repoLink(repo, this.tracked);
  }

  #props(page: Domain.WikiPage, topics: ReadonlyArray<Domain.WikiPage>) {
    const repo = isRepoPage(page) ? page.path.slice("repos/".length) : null;

    const users = page.path.startsWith("sources/")
      ? usedBy(this.pages, page)
      : [];

    return html`<dl class="props">
      <dt>Kind</dt>
      <dd><gw-chip size="small">${kindLabel(page.kind)}</gw-chip></dd>
      ${
        repo === null
          ? nothing
          : html`<dt>Repository</dt>
              <dd>
                ${externalLink(`https://github.com/${repo}`, "GitHub")}
                ${
                  this.tracked.has(repo.toLowerCase())
                    ? repoLink(repo, this.tracked, "In Upkeep")
                    : nothing
                }
              </dd>`
      }
      ${
        page.links.length === 0
          ? nothing
          : html`<dt>${page.links.length === 1 ? "Link" : "Links"}</dt>
              <dd>
                ${page.links.map((link) =>
                  externalLink(
                    link,
                    link.replace(/^https?:\/\//, "").replace(/\/$/, ""),
                  ),
                )}
              </dd>`
      }
      ${
        users.length === 0
          ? nothing
          : html`<dt>Used by</dt>
              <dd>${users.map((each) => this.#repo(each))}</dd>`
      }
      ${
        repo !== null || page.repos.length === 0 || users.length > 0
          ? nothing
          : html`<dt>Repository</dt>
              <dd>${page.repos.map((each) => this.#repo(each))}</dd>`
      }
      ${
        topics.length === 0
          ? nothing
          : html`<dt>Pages</dt>
              <dd>
                ${topics.map(
                  (topic) =>
                    html`<a href=${wikiPageHref(topic.path)}
                      >${topic.title}</a
                    >`,
                )}
              </dd>`
      }
      ${
        page.checked === null
          ? nothing
          : html`<dt>Checked</dt>
              <dd>${shortDay(page.checked)} ${page.checked.slice(0, 4)}</dd>`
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

  /** What a repository uses, as cards by the kind of each source. */
  #uses(uses: ReadonlyArray<Use>) {
    const byPath = new Map(this.pages.map((page) => [page.path, page]));

    const kinds = Map.groupBy(
      uses,
      (use) => byPath.get(use.path)?.kind ?? "other",
    );

    const card = (use: Use) => {
      const source = byPath.get(use.path);
      const title = source?.title ?? use.path.split("/").at(-1) ?? use.path;

      const content = html`${icon(kindIcon(source?.kind ?? null))}
        <span>
          <span class="use-title">${title}</span>
          ${
            use.line === ""
              ? nothing
              : html`<span class="use-line"
                  >${inline(use.line, this.titles)}</span
                >`
          }
        </span>`;

      return source === undefined
        ? html`<div
            class="use missing"
            title=${`The wiki has no ${use.path} page yet`}
          >
            ${content}
          </div>`
        : html`<a class="use" href=${wikiPageHref(use.path)}>${content}</a>`;
    };

    return html`<section class="uses" aria-label="Uses">
      ${[...kinds]
        .toSorted(([a], [b]) => byKind(a, b))
        .map(
          ([kind, list]) =>
            html`<p class="label">
                ${kind === "other" ? "Not in the wiki yet" : kindGroupLabel(kind)}
              </p>
              <div class="use-grid">${list.map(card)}</div>`,
        )}
    </section>`;
  }

  override render() {
    const page = this.pages.find((each) => each.path === this.path);

    if (page === undefined)
      return empty(phBooks, `The wiki has no ${this.path} page yet.`);

    const lineage = lineageOf(this.pages, page.path);
    const top = lineage[0] ?? page;

    const group = groupsOf(this.pages).find(
      (each) => each.key === groupKey(top),
    );

    const topics = topicsOf(this.pages, page.path);
    const uses = usesOf(page);
    const gaps = gapsIn(page).length;
    const lede = ledeOf(page);
    const from = linkedFrom(this.pages, page.path);

    // The lede and the Uses cards say what the text says, so it isn't drawn twice
    const body = withoutLede(
      uses.length === 0 ? page.body : withoutSection(page.body, "Uses"),
      lede,
    );

    return html`<p class="crumbs">
        <a href=${wikiHref}>Wiki</a>${
          group === undefined
            ? nothing
            : html` / <a href=${wikiGroupHref(group.key)}>${group.label}</a>`
        }${lineage.map(
          (each) =>
            html` / <a href=${wikiPageHref(each.path)}>${each.title}</a>`,
        )}
      </p>
      <h1>
        ${icon(kindIcon(page.kind))} ${page.title}
        ${
          gaps === 0
            ? nothing
            : html`<a href=${wikiGapsHref}
                ><gw-chip size="small" tone="warning"
                  >${gaps} ${gaps === 1 ? "gap" : "gaps"}</gw-chip
                ></a
              >`
        }
      </h1>
      ${lede === "" ? nothing : html`<p class="lede">${inline(lede, this.titles)}</p>`}
      ${this.#props(page, topics)}
      ${uses.length === 0 ? nothing : this.#uses(uses)}
      <upkeep-markdown
        .content=${body}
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
