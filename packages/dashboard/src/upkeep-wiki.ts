/**
 * `upkeep-wiki`: the wiki of what's been learned from outside sources and the
 * decisions on them, as a knowledge base. Three tabs, each with its own
 * address: Pages, every source and repository page with its line from the
 * index, each opening on a page of its own; Log, what was filed and when,
 * newest first; and Sent, what agents and you sent for it and how the `wiki`
 * job filed each. A search by words or by meaning sits over them all. The
 * pages live in the notes vault.
 */
import type { Domain } from "@upkeep/api";
import { GwCheckbox } from "@timmo001/groundwork-ui/gw-checkbox.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { css, html, LitElement, nothing } from "lit";
import { always, AtomController } from "./AtomController.ts";
import {
  jobHref,
  runHref,
  wikiHref,
  wikiLogHref,
  wikiPageHref,
  wikiSentHref,
} from "./hrefs.ts";
import {
  phBooks,
  phClockCounterClockwise,
  phMagnifyingGlass,
} from "./icons.ts";
import {
  empty,
  externalLink,
  Kept,
  shared,
  time,
  view,
  written,
} from "./ui.ts";
import { type WikiTab, wikiEntries, wikiPages, wikiSearch } from "./upkeep.ts";
import {
  byKind,
  kindLabel,
  type LogEntry,
  logEntries,
  ownPages,
  summaries,
  summaryOf,
  titlesOf,
} from "./wiki.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-divider.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-section.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import "./upkeep-markdown.ts";

type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

const stateTone: Record<Domain.WikiEntryState, Tone> = {
  queued: "neutral",
  filing: "accent",
  filed: "success",
  failed: "danger",
};

const tabs: ReadonlyArray<{
  readonly value: WikiTab;
  readonly label: string;
  readonly hint: string;
  readonly href: string;
}> = [
  {
    value: "pages",
    label: "Pages",
    hint: "Every source and repository page",
    href: wikiHref,
  },
  {
    value: "log",
    label: "Log",
    hint: "What was filed into the wiki and when",
    href: wikiLogHref,
  },
  {
    value: "sent",
    label: "Sent",
    hint: "What agents and you sent for the wiki, and how each was filed",
    href: wikiSentHref,
  },
];

const sender = (entry: Domain.WikiEntry) =>
  entry.run !== null
    ? html`an agent in <a href=${runHref(entry.run)}>its run</a>`
    : entry.session !== null
      ? html`OpenCode session <code>${entry.session}</code>`
      : html`you`;

const day = new Intl.DateTimeFormat(undefined, { dateStyle: "full" });

/** A `YYYY-MM-DD` day as it reads, such as Monday 7 December 2026. */
const dayName = (value: string) => {
  const parsed = new Date(`${value}T00:00:00`);

  return Number.isNaN(parsed.getTime()) ? value : day.format(parsed);
};

/**
 * A line of Markdown inside something that's a link itself, such as a card:
 * its `code` and the search's **matches** drawn, its links as their text, so
 * no link sits inside another.
 */
const inline = (text: string) =>
  text
    .replaceAll(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_, path, label) =>
      String(label ?? path),
    )
    .replaceAll(/\[([^\]\n]+)\]\([^)\n]+\)/g, "$1")
    .split(/(`[^`]+`|\*\*[^*]+\*\*)/)
    .map((part) =>
      part.startsWith("`") && part.endsWith("`") && part.length > 1
        ? html`<code>${part.slice(1, -1)}</code>`
        : part.startsWith("**") && part.endsWith("**") && part.length > 3
          ? html`<mark>${part.slice(2, -2)}</mark>`
          : part,
    );

/** Show a page of the dashboard, as a link within it does. */
const go = (href: string) => {
  history.pushState(null, "", new URL(href, document.baseURI).href);
  window.dispatchEvent(new PopStateEvent("popstate"));
};

export class UpkeepWiki extends LitElement {
  static override properties = {
    tab: {},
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
        flex: 1 1 18rem;
        max-width: 32rem;
      }

      .summary {
        margin: 0;
        color: var(--gw-color-text-secondary);
        line-height: 1.5;
        overflow-wrap: anywhere;
      }

      .summary code {
        font-size: 0.9em;
      }

      mark {
        border-radius: 2px;
        background: color-mix(in srgb, var(--gw-color-accent) 25%, transparent);
        color: inherit;
      }

      .entry-title {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
        margin: 0 0 var(--gw-space-1);
        color: var(--gw-color-text-strong);
        font-weight: var(--gw-font-weight-strong);
      }

      .entry + gw-divider {
        margin-block: var(--gw-space-3);
      }
    `,
  ];

  /** The tab the address picks. */
  declare tab: WikiTab;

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

  readonly #titles = new Kept<ReadonlyMap<string, string>>();

  constructor() {
    super();
    this.tab = "pages";
    this._query = "";
    this._meaning = false;
    this._asked = "";
  }

  /** What's being searched for, as the results show it, or empty for none. */
  get #searched() {
    return (this._meaning ? this._asked : this._query).trim();
  }

  /** A page as a card that opens it, with its line from the index. */
  #card(page: Domain.WikiPage, known: ReadonlyMap<string, string>) {
    const summary = summaryOf(page, known);

    return html`<gw-card
      level="3"
      heading=${page.title}
      href=${wikiPageHref(page.path)}
      description=${page.checked === null ? page.path : `Checked ${page.checked}`}
    >
      ${summary === "" ? nothing : html`<p class="summary">${inline(summary)}</p>`}
    </gw-card>`;
  }

  #grid(
    pages: ReadonlyArray<Domain.WikiPage>,
    known: ReadonlyMap<string, string>,
  ) {
    return html`<gw-grid max="3">
      ${pages
        .toSorted((a, b) => a.title.localeCompare(b.title))
        .map((page) => this.#card(page, known))}
    </gw-grid>`;
  }

  /** Sources by kind, then repositories, then anything else. */
  #pagesTab(pages: ReadonlyArray<Domain.WikiPage>) {
    const listed = pages.filter((page) => !ownPages.has(page.path));

    if (listed.length === 0)
      return empty(phBooks, "The wiki has no pages indexed yet.");

    const known = summaries(pages);
    const sources = listed.filter((page) => page.path.startsWith("sources/"));
    const repos = listed.filter((page) => page.path.startsWith("repos/"));

    const other = listed.filter(
      (page) => !sources.includes(page) && !repos.includes(page),
    );

    const kinds = [
      ...new Set(sources.map((page) => page.kind ?? "other")),
    ].toSorted(byKind);

    return html`<gw-stack gap="l">
      ${
        sources.length === 0
          ? nothing
          : html`<gw-section
              heading="Sources"
              count=${sources.length}
              storage-key="upkeep.wiki.sources"
            >
              <gw-stack gap="l">
                ${kinds.map((kind) => {
                  const ofKind = sources.filter(
                    (page) => (page.kind ?? "other") === kind,
                  );

                  return html`<gw-section
                    level="3"
                    heading=${kind === "other" ? "Other" : kindLabel(kind)}
                    count=${ofKind.length}
                  >
                    ${this.#grid(ofKind, known)}
                  </gw-section>`;
                })}
              </gw-stack>
            </gw-section>`
      }
      ${
        repos.length === 0
          ? nothing
          : html`<gw-section
              heading="Repositories"
              count=${repos.length}
              storage-key="upkeep.wiki.repos"
            >
              ${this.#grid(repos, known)}
            </gw-section>`
      }
      ${
        other.length === 0
          ? nothing
          : html`<gw-section heading="Other pages" count=${other.length}>
              ${this.#grid(other, known)}
            </gw-section>`
      }
    </gw-stack>`;
  }

  #logEntry(entry: LogEntry, titles: ReadonlyMap<string, string>) {
    return html`<div class="entry">
      <p class="entry-title">
        ${entry.title}
        ${
          entry.type === ""
            ? nothing
            : html`<gw-chip
                size="xs"
                tone=${entry.type === "lint" ? "warning" : "neutral"}
                >${entry.type}</gw-chip
              >`
        }
      </p>
      <upkeep-markdown
        .content=${entry.body}
        .wikiPages=${titles}
      ></upkeep-markdown>
    </div>`;
  }

  /** The log's entries, newest first, a card for each day. */
  #logTab(pages: ReadonlyArray<Domain.WikiPage>) {
    const log = pages.find((page) => page.path === "log");
    const entries = log === undefined ? [] : logEntries(log.body).toReversed();

    if (entries.length === 0)
      return empty(phClockCounterClockwise, "Nothing has been filed yet.");

    const titles = titlesOf(this.#titles, pages);
    const days = Map.groupBy(entries, (entry) => entry.day);

    return html`<gw-stack>
      ${[...days].map(
        ([when, list]) =>
          html`<gw-card
            heading=${when === "" ? "Undated" : dayName(when)}
            description=${`${list.length} ${list.length === 1 ? "entry" : "entries"}`}
          >
            ${list.map(
              (entry, index) =>
                html`${this.#logEntry(entry, titles)}${
                  index < list.length - 1
                    ? html`<gw-divider></gw-divider>`
                    : nothing
                }`,
            )}
          </gw-card>`,
      )}
    </gw-stack>`;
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

  #sentTab() {
    return view(this.#entries.value, (entries) =>
      entries.length === 0
        ? empty(
            phBooks,
            "Nothing has been sent for the wiki yet. Agents send entries with wiki_add.",
          )
        : html`<gw-stack gap="s">
            ${entries.map((entry) => this.#entry(entry))}
          </gw-stack>`,
    );
  }

  /** The pages matching the search, each a card that opens it. */
  #results(pages: ReadonlyArray<Domain.WikiPage>, query: string) {
    return view(this.#hits.value, (hits) => {
      const byPath = new Map(pages.map((page) => [page.path, page]));

      return html`<gw-section heading="Matching pages" count=${hits.length}>
        ${
          hits.length === 0
            ? empty(phMagnifyingGlass, `No page mentions ${query}.`)
            : html`<gw-stack gap="s">
                ${hits.map((hit) => {
                  const page = byPath.get(hit.path);

                  return html`<gw-card
                    level="3"
                    heading=${page?.title ?? hit.title}
                    href=${wikiPageHref(hit.path)}
                    description=${hit.path}
                  >
                    ${
                      hit.kind === null
                        ? nothing
                        : html`<gw-chip slot="actions" size="xs"
                            >${kindLabel(hit.kind)}</gw-chip
                          >`
                    }
                    <p class="summary">${inline(hit.snippet)}</p>
                  </gw-card>`;
                })}
              </gw-stack>`
        }
      </gw-section>`;
    });
  }

  #content(pages: ReadonlyArray<Domain.WikiPage>) {
    const query = this.#searched;

    if (this._meaning && query === "" && this._query.trim() !== "")
      return html`<p class="meta">Press Enter to search by meaning.</p>`;

    if (query !== "") return this.#results(pages, query);

    switch (this.tab) {
      case "log":
        return this.#logTab(pages);
      case "sent":
        return this.#sentTab();
      case "pages":
        return this.#pagesTab(pages);
    }
  }

  override render() {
    return html`<gw-stack gap="l">
      <gw-page-header
        heading="Wiki"
        description="What agents and you learned from outside sources, and the decisions on them"
      ></gw-page-header>
      <gw-row>
        <gw-input
          class="search"
          label="Search the wiki"
          label-hidden
          placeholder="Search the wiki"
          icon=${phMagnifyingGlass}
          .value=${this._query}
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
      </gw-row>
      ${
        this.#searched === ""
          ? html`<gw-segmented
              label="Wiki"
              value=${this.tab}
              .options=${tabs.map((tab) => ({
                value: tab.value,
                label: tab.label,
                hint: tab.hint,
              }))}
              @change=${(event: Event) => {
                const value =
                  event.currentTarget instanceof GwSegmented
                    ? event.currentTarget.value
                    : "";

                const tab = tabs.find((each) => each.value === value);

                if (tab !== undefined) go(tab.href);
              }}
            ></gw-segmented>`
          : nothing
      }
      ${view(this.#pages.value, (pages) => this.#content(pages))}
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
