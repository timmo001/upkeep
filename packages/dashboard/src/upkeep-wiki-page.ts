/**
 * `upkeep-wiki-page`: one page of the wiki on a page of its own, such as
 * `wiki/sources/wcag-2-2`. The page's text fills the main column, drawn as
 * GitHub would with its `[[links]]` going to each page here, and beside it
 * what the page is about: its kind, the day it was checked, the source's own
 * links, the repositories it touches, an outline of its headings and the
 * pages that link to it.
 */
import type { Domain } from "@upkeep/api";
import { Option, Schema } from "effect";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { always, AtomController } from "./AtomController.ts";
import { wikiHref, wikiPageHref } from "./hrefs.ts";
import { phArrowLeft, phBooks } from "./icons.ts";
import {
  empty,
  externalLink,
  Kept,
  repoLink,
  shared,
  time,
  trackedOf,
  view,
} from "./ui.ts";
import { type MarkdownHeading, UpkeepMarkdown } from "./upkeep-markdown.ts";
import { repos, wikiPages } from "./upkeep.ts";
import { kindLabel, linkedFrom, titlesOf } from "./wiki.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-facts.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/layout.ts";

const decodeHeadings = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      text: Schema.String,
      level: Schema.Finite,
    }),
  ),
);

/** Headings as `headings` fires them. */
const headingsOf = (event: Event): ReadonlyArray<MarkdownHeading> =>
  Option.getOrElse(
    decodeHeadings(event instanceof CustomEvent ? event.detail : null),
    () => [],
  );

export class UpkeepWikiPage extends LitElement {
  static override properties = {
    path: {},
    _headings: { state: true },
  };

  static override styles = [
    shared,
    css`
      /* The text, then what it's about beside it, under it on a narrow
         screen so the text comes first */
      .layout {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(16rem, 20rem);
        gap: var(--gw-space-6);
        align-items: start;
      }

      article {
        min-width: 0;
        max-width: 56rem;
      }

      aside {
        position: sticky;
        top: calc(
          var(--gw-app-bar-height, 3.5rem) + env(safe-area-inset-top, 0px) +
            var(--gw-space-3)
        );
        max-height: calc(
          100dvh - var(--gw-app-bar-height, 3.5rem) - 2 * var(--gw-space-3)
        );
        overflow-y: auto;
      }

      @media (max-width: 60rem) {
        .layout {
          grid-template-columns: minmax(0, 1fr);
        }

        aside {
          position: static;
          max-height: none;
        }
      }

      ul {
        margin: 0;
        padding: 0;
        list-style: none;
        overflow-wrap: anywhere;
      }

      li + li {
        margin-top: var(--gw-space-1);
      }

      nav li.level-3 {
        padding-inline-start: var(--gw-space-3);
      }

      nav a,
      .linked a {
        text-decoration: none;
      }

      nav a:hover,
      .linked a:hover {
        text-decoration: underline;
      }

      .chips {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1);
      }

      .muted {
        font-size: var(--gw-font-size-s);
      }
    `,
  ];

  /** The page's path in the wiki, such as `sources/wcag-2-2`. */
  declare path: string;

  /** The page's headings, for its outline. */
  declare _headings: ReadonlyArray<MarkdownHeading>;

  readonly #pages = new AtomController(this, () => wikiPages, always);

  readonly #repos = new AtomController(this, () => repos);

  readonly #titles = new Kept<ReadonlyMap<string, string>>();

  #markdown: UpkeepMarkdown | undefined;

  constructor() {
    super();
    this.path = "";
    this._headings = [];
  }

  readonly #onHeadings = (event: Event) => {
    const next = headingsOf(event);

    if (JSON.stringify(next) !== JSON.stringify(this._headings))
      this._headings = next;
  };

  #header(heading: string, description: string) {
    return html`<gw-page-header heading=${heading} description=${description}>
      <gw-button
        slot="start"
        href=${wikiHref}
        appearance="plain"
        variant="neutral"
        icon=${phArrowLeft}
        labels="hide"
        >Wiki</gw-button
      >
    </gw-page-header>`;
  }

  /** A repository it touches: its wiki page when there is one, else its page in Upkeep. */
  #repo(
    repo: string,
    titles: ReadonlyMap<string, string>,
    tracked: ReadonlySet<string>,
  ) {
    const path = `repos/${repo}`;

    return path !== this.path && titles.has(path)
      ? html`<a href=${wikiPageHref(path)}>${repo}</a>`
      : repoLink(repo, tracked);
  }

  #about(
    page: Domain.WikiPage,
    titles: ReadonlyMap<string, string>,
    tracked: ReadonlySet<string>,
  ) {
    return html`<gw-card heading="About" level="2">
      <gw-facts>
        <dt>Kind</dt>
        <dd>${kindLabel(page.kind)}</dd>
        ${
          page.checked === null
            ? nothing
            : html`<dt>Checked</dt>
                <dd>${page.checked}</dd>`
        }
        ${
          page.links.length === 0
            ? nothing
            : html`<dt>${page.links.length === 1 ? "Link" : "Links"}</dt>
                <dd>
                  <ul>
                    ${page.links.map(
                      (link) =>
                        html`<li>
                          ${externalLink(link, link.replace(/^https?:\/\//, ""))}
                        </li>`,
                    )}
                  </ul>
                </dd>`
        }
        ${
          page.repos.length === 0
            ? nothing
            : html`<dt>${page.kind === "repo" ? "Repository" : "Touches"}</dt>
                <dd>
                  <ul>
                    ${page.repos.map(
                      (repo) =>
                        html`<li>${this.#repo(repo, titles, tracked)}</li>`,
                    )}
                  </ul>
                </dd>`
        }
        ${
          page.tags.length === 0
            ? nothing
            : html`<dt>Tags</dt>
                <dd class="chips">
                  ${page.tags.map((tag) => html`<gw-chip size="xs">${tag}</gw-chip>`)}
                </dd>`
        }
        <dt>Indexed</dt>
        <dd>${time(page.at)}</dd>
      </gw-facts>
    </gw-card>`;
  }

  /** The page's headings, each scrolling the text to it. */
  #outline() {
    const headings = this._headings.filter((heading) => heading.level > 1);

    if (headings.length < 2) return nothing;

    return html`<gw-card heading="On this page" level="2">
      <nav aria-label="On this page">
        <ul>
          ${headings.map(
            (heading) =>
              html`<li class=${`level-${heading.level}`}>
                <a
                  href=${`#${heading.id}`}
                  @click=${(event: Event) => {
                    event.preventDefault();
                    this.#markdown?.scrollToHeading(heading.id);
                  }}
                  >${heading.text}</a
                >
              </li>`,
          )}
        </ul>
      </nav>
    </gw-card>`;
  }

  #linkedFrom(pages: ReadonlyArray<Domain.WikiPage>) {
    const from = linkedFrom(pages, this.path);

    if (from.length === 0) return nothing;

    return html`<gw-card heading="Linked from" level="2" class="linked">
      <ul>
        ${from.map(
          (page) =>
            html`<li>
              <a href=${wikiPageHref(page.path)}>${page.title}</a>
              <span class="muted">${kindLabel(page.kind)}</span>
            </li>`,
        )}
      </ul>
    </gw-card>`;
  }

  override render() {
    return view(this.#pages.value, (pages) => {
      const page = pages.find((each) => each.path === this.path);

      if (page === undefined) {
        return html`<gw-stack gap="l">
          ${this.#header(this.path, "Not in the wiki")}
          ${empty(phBooks, `The wiki has no ${this.path} page yet.`)}
        </gw-stack>`;
      }

      const titles = titlesOf(this.#titles, pages);

      return html`<gw-stack gap="l">
        ${this.#header(
          page.title,
          [kindLabel(page.kind), page.path].join(" · "),
        )}
        <div class="layout">
          <article>
            <upkeep-markdown
              .content=${page.body}
              .wikiPages=${titles}
              @headings=${this.#onHeadings}
              ${ref((element) => {
                this.#markdown =
                  element instanceof UpkeepMarkdown ? element : undefined;
              })}
            ></upkeep-markdown>
          </article>
          <aside>
            <gw-stack>
              ${this.#about(page, titles, trackedOf(this.#repos.value))}
              ${this.#outline()} ${this.#linkedFrom(pages)}
            </gw-stack>
          </aside>
        </div>
      </gw-stack>`;
    });
  }
}

customElements.define("upkeep-wiki-page", UpkeepWikiPage);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-wiki-page": UpkeepWikiPage;
  }
}
