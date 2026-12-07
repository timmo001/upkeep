/**
 * `upkeep-wiki`: the wiki of what's been learned from outside sources and the
 * decisions on them. Search its pages, read each, and see what agents and you
 * sent for it and how the `wiki` job filed each: queued, being filed, filed in
 * a commit, or failed and why. The pages live in the notes vault.
 */
import type { Domain } from "@upkeep/api";
import { GwCheckbox } from "@timmo001/groundwork-ui/gw-checkbox.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import { css, html, LitElement, nothing } from "lit";
import { always, AtomController } from "./AtomController.ts";
import { jobHref, runHref } from "./hrefs.ts";
import { phBooks, phMagnifyingGlass } from "./icons.ts";
import { empty, externalLink, shared, time, view, written } from "./ui.ts";
import { wikiEntries, wikiPages, wikiSearch } from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-section.ts";
import "@timmo001/groundwork-ui/define/layout.ts";

type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

const stateTone: Record<Domain.WikiEntryState, Tone> = {
  queued: "neutral",
  filing: "accent",
  filed: "success",
  failed: "danger",
};

const sender = (entry: Domain.WikiEntry) =>
  entry.run !== null
    ? html`an agent in <a href=${runHref(entry.run)}>its run</a>`
    : entry.session !== null
      ? html`OpenCode session <code>${entry.session}</code>`
      : html`you`;

/** The order pages show in: sources, then repositories, then the rest. */
const order = (page: Domain.WikiPage) =>
  page.path.startsWith("sources/") ? 0 : page.path.startsWith("repos/") ? 1 : 2;

export class UpkeepWiki extends LitElement {
  static override properties = {
    _query: { state: true },
    _meaning: { state: true },
    _asked: { state: true },
  };

  static override styles = [
    shared,
    css`
      .meta {
        margin: var(--gw-space-2) 0 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }

      ul {
        margin: var(--gw-space-2) 0 0;
        padding-left: 1.25em;
        overflow-wrap: anywhere;
      }

      gw-input.search {
        max-width: 24rem;
      }
    `,
  ];

  declare _query: string;

  /** Whether the search is by meaning, through QMD, rather than by words. */
  declare _meaning: boolean;

  /** The search by meaning last asked with Enter, as each takes a while. */
  declare _asked: string;

  readonly #entries = new AtomController(this, () => wikiEntries, always);

  readonly #pages = new AtomController(this, () => wikiPages, always);

  readonly #hits = new AtomController(this, () =>
    wikiSearch(
      this._meaning ? `meaning:${this._asked.trim()}` : this._query.trim(),
    ),
  );

  constructor() {
    super();
    this._query = "";
    this._meaning = false;
    this._asked = "";
  }

  /** What's being searched for, as the results show it, or empty for none. */
  get #searched() {
    return (this._meaning ? this._asked : this._query).trim();
  }

  #page(page: Domain.WikiPage, open = false) {
    return html`<gw-expansion
      heading=${page.title}
      description=${page.path}
      ?open=${open}
    >
      ${page.kind === null ? nothing : html`<gw-chip slot="actions" size="xs">${page.kind}</gw-chip>`}
      ${written(page.body)}
      <p class="meta">
        ${page.checked === null ? "" : `Checked ${page.checked} · `}${
          page.repos.length === 0 ? "" : `Touches ${page.repos.join(", ")} · `
        }indexed
        ${time(page.at)}
      </p>
    </gw-expansion>`;
  }

  #pagesSection(pages: ReadonlyArray<Domain.WikiPage>) {
    const query = this.#searched;

    if (this._meaning && query === "" && this._query.trim() !== "")
      return html`<p class="meta">Press Enter to search by meaning.</p>`;

    if (query !== "")
      return view(this.#hits.value, (hits) => {
        const byPath = new Map(pages.map((page) => [page.path, page]));

        return html`<gw-section heading="Matching pages" count=${hits.length}>
          ${
            hits.length === 0
              ? empty(phMagnifyingGlass, `No page mentions ${query}.`)
              : html`<gw-stack gap="s">
                  ${hits.map((hit) => {
                    const page = byPath.get(hit.path);

                    return page === undefined
                      ? nothing
                      : html`${written(`${hit.snippet}`)}${this.#page(page)}`;
                  })}
                </gw-stack>`
          }
        </gw-section>`;
      });

    return html`<gw-section
      heading="Pages"
      count=${pages.length}
      storage-key="upkeep.wiki.pages"
    >
      ${
        pages.length === 0
          ? empty(phBooks, "The wiki has no pages indexed yet.")
          : html`<gw-stack gap="s">
              ${pages
                .toSorted(
                  (a, b) => order(a) - order(b) || a.path.localeCompare(b.path),
                )
                .map((page) => this.#page(page))}
            </gw-stack>`
      }
    </gw-section>`;
  }

  #entry(entry: Domain.WikiEntry) {
    return html`<gw-expansion
      heading=${entry.about}
      description=${entry.repos.join(", ")}
    >
      <gw-chip slot="actions" size="xs" tone=${stateTone[entry.state]}
        >${entry.state}</gw-chip
      >
      ${written(entry.text)}
      ${
        entry.links.length === 0
          ? nothing
          : html`<ul>
              ${entry.links.map((link) => html`<li>${externalLink(link, link)}</li>`)}
            </ul>`
      }
      <p class="meta">
        Sent by ${sender(entry)} ${time(entry.at)}
        ${entry.commit === null ? nothing : html` · filed in ${entry.commit.slice(0, 7)}`}
      </p>
      ${
        entry.note === null
          ? nothing
          : html`<p class="meta">
                ${entry.state === "failed" ? "Why it failed" : "The agent said"}
              </p>
              ${written(entry.note)}`
      }
    </gw-expansion>`;
  }

  override render() {
    return html`<gw-stack gap="l">
      <gw-page-header
        heading="Wiki"
        description="What agents and you learned from outside sources, and the decisions on them"
      ></gw-page-header>
      <gw-input
        class="search"
        label="Search the wiki"
        label-hidden
        placeholder="Search the wiki"
        icon=${phMagnifyingGlass}
        @input=${(event: Event) => {
          if (event.currentTarget instanceof GwInput)
            this._query = event.currentTarget.value;
        }}
        @keydown=${(event: KeyboardEvent) => {
          if (event.key === "Enter") this._asked = this._query;
        }}
      ></gw-input>
      <gw-switch
        label="By meaning"
        hint="Search what a question means, through QMD, rather than its words; press Enter to search"
        ?checked=${this._meaning}
        @change=${(event: Event) => {
          this._meaning =
            event.currentTarget instanceof GwCheckbox &&
            event.currentTarget.checked;
          this._asked = this._meaning ? this._query : "";
        }}
      ></gw-switch>
      ${view(this.#pages.value, (pages) => this.#pagesSection(pages))}
      ${view(
        this.#entries.value,
        (entries) =>
          html`<gw-section
            heading="Sent for the wiki"
            count=${entries.length}
            collapsed
            storage-key="upkeep.wiki.entries"
          >
            ${
              entries.length === 0
                ? empty(
                    phBooks,
                    "Nothing has been sent for the wiki yet. Agents send entries with wiki_add.",
                  )
                : html`<gw-stack gap="s">
                    ${entries.map((entry) => this.#entry(entry))}
                  </gw-stack>`
            }
          </gw-section>`,
      )}
      <p class="muted">
        The <a href=${jobHref("wiki")}>wiki job</a> files what's sent into the
        wiki's pages in the notes vault, and indexes them here.
      </p>
    </gw-stack>`;
  }
}

customElements.define("upkeep-wiki", UpkeepWiki);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-wiki": UpkeepWiki;
  }
}
