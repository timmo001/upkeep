/**
 * `upkeep-wiki`: the wiki as a knowledge base of each codebase and
 * everything it's built on. A side view down the left holds the search,
 * then Home, Gaps, Log and Sent, then the repositories by owner and the
 * sources by kind, each folding open to its pages and their topic pages,
 * with the open page's headings under it; on a phone it opens as a sheet from
 * Browse. Beside it is what that picks: the home, with a card for each
 * repository, the sources by kind and what changed lately; one group's pages
 * as rows; every gap still to fill; the filing log, newest first; what was
 * sent and how the `wiki` job filed each; a page of its own; or what a search
 * found, the pages it names first. `/` goes to the search. The pages live in
 * the notes vault.
 */
import type { Domain } from "@upkeep/api";
import { GwCheckbox } from "@timmo001/groundwork-ui/gw-checkbox.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import type { NavItem } from "@timmo001/groundwork-ui/gw-nav-list.ts";
import { GwSideLayout } from "@timmo001/groundwork-ui/gw-side-layout.ts";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { always, AtomController } from "./AtomController.ts";
import {
  jobHref,
  runHref,
  wikiGapsHref,
  wikiGroupHref,
  wikiHref,
  wikiLogHref,
  wikiPageHref,
  wikiSentHref,
} from "./hrefs.ts";
import {
  phBooks,
  phCircleDashed,
  phClockCounterClockwise,
  phHouse,
  phMagnifyingGlass,
  phPaperPlaneRight,
} from "./icons.ts";
import {
  empty,
  externalLink,
  icon,
  Kept,
  shared,
  skeletonRows,
  time,
  trackedOf,
  view,
  written,
} from "./ui.ts";
import type { MarkdownHeading } from "./upkeep-markdown.ts";
import { headingsOf, UpkeepWikiPage } from "./upkeep-wiki-page.ts";
import {
  repos,
  type WikiTab,
  wikiEntries,
  wikiPages,
  wikiSearch,
} from "./upkeep.ts";
import {
  gapsIn,
  gapsOf,
  groupsOf,
  isRepoPage,
  jumpTo,
  type LogEntry,
  logEntries,
  summaries,
  summaryOf,
  titlesOf,
  topicsOf,
  usesOf,
  type WikiGroup,
} from "./wiki.ts";
import {
  inline,
  shortDay,
  wikiRow,
  wikiRows,
  wikiRowStyles,
} from "./wiki-row.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-divider.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-nav-list.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-side-layout.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import "./upkeep-markdown.ts";
import "./upkeep-wiki-page.ts";

type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

const stateTone: Record<Domain.WikiEntryState, Tone> = {
  queued: "neutral",
  filing: "accent",
  filed: "success",
  failed: "danger",
};

const sectionHeadings = {
  repos: "Repositories",
  sources: "Sources",
  other: "Other",
} as const;

const sections = ["repos", "sources", "other"] as const;

/** What an outline row's `value` starts with, before its heading's id. */
const headingValue = "heading:";

/** How many sources a repository's card names before saying how many more. */
const usesShown = 4;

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

const decodePick = Schema.decodeUnknownOption(
  Schema.Struct({ value: Schema.String }),
);

/** The `value` a nav list's `pick` carries. */
const picked = (event: Event) =>
  Option.match(decodePick(event instanceof CustomEvent ? event.detail : null), {
    onNone: () => "",
    onSome: ({ value }) => value,
  });

/** Whether a key press is typing into something, so `/` is a character there. */
const typing = (event: KeyboardEvent) =>
  event
    .composedPath()
    .some(
      (target) =>
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement),
    );

export class UpkeepWiki extends LitElement {
  static override properties = {
    tab: {},
    group: {},
    path: {},
    _query: { state: true },
    _meaning: { state: true },
    _asked: { state: true },
    _headings: { state: true },
  };

  static override styles = [
    shared,
    wikiRowStyles,
    css`
      .side {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-3);
      }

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

      .heading {
        display: flex;
        gap: var(--gw-space-2);
        align-items: center;
        margin: 0 0 var(--gw-space-4);
        color: var(--gw-color-text-strong);
        font-size: var(--gw-font-size-xl);
      }

      .heading .more {
        margin-left: auto;
        font-size: var(--gw-font-size-s);
        font-weight: normal;
      }

      * + .heading {
        margin-top: var(--gw-space-7);
      }

      .list-group {
        margin: var(--gw-space-5) 0 var(--gw-space-2);
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
        font-weight: var(--gw-font-weight-strong);
        letter-spacing: 0.04em;
        text-transform: uppercase;
      }

      .heading + .list-group {
        margin-top: 0;
      }

      .counts {
        margin: 0 0 var(--gw-space-5);
        color: var(--gw-color-text-secondary);
      }

      .cards {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr));
        gap: var(--gw-space-3);
      }

      .card {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
        padding: var(--gw-space-4);
        border: var(--gw-border-width, 1px) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-panel);
        background: var(--gw-color-surface-raised);
        color: inherit;
        text-decoration: none;
      }

      a.card:hover {
        background: var(--gw-color-fill-neutral-hovered);
      }

      a.card:focus-visible {
        outline: var(--gw-focus-width) solid var(--gw-color-focus);
        outline-offset: var(--gw-focus-offset);
      }

      .card-title {
        display: flex;
        gap: var(--gw-space-2);
        align-items: center;
        color: var(--gw-color-text-strong);
        font-weight: var(--gw-font-weight-strong);
        overflow-wrap: anywhere;
      }

      .card-title .icon {
        flex: none;
        color: var(--gw-color-text-secondary);
      }

      .card-title .count {
        margin-left: auto;
        color: var(--gw-color-text-secondary);
        font-weight: normal;
      }

      .card-line {
        margin: 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
        line-height: 1.45;
      }

      .card-line code {
        padding: 0.1em 0.3em;
        border-radius: 4px;
        background: color-mix(in srgb, currentColor 10%, transparent);
        font-size: 0.875em;
      }

      .chips {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1);
        margin-top: auto;
      }

      .gap-text {
        line-height: 1.45;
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

  /** The view the address picks, when it isn't a page. */
  declare tab: WikiTab;

  /** The group the address narrows the pages to, such as `kind/spec`, or empty. */
  declare group: string;

  /** The page the address opens, such as `sources/wcag-2-2`, or empty. */
  declare path: string;

  declare _query: string;

  /** Whether the search is by meaning, through QMD, rather than by words. */
  declare _meaning: boolean;

  /** The search by meaning last asked with Enter, as each takes a while. */
  declare _asked: string;

  /** The open page's headings, for its outline in the side view. */
  declare _headings: ReadonlyArray<MarkdownHeading>;

  readonly #entries = new AtomController(this, () => wikiEntries, always);

  readonly #pages = new AtomController(this, () => wikiPages, always);

  readonly #repos = new AtomController(this, () => repos);

  readonly #hits = new AtomController(this, () =>
    wikiSearch(
      this._meaning ? `meaning:${this._asked.trim()}` : this._query.trim(),
    ),
  );

  readonly #titles = new Kept<ReadonlyMap<string, string>>();

  /** The side view's items, kept while what they're made from is the same. */
  readonly #items = new Kept<ReadonlyArray<NavItem>>();

  #layout: GwSideLayout | undefined;

  #page: UpkeepWikiPage | undefined;

  #search: GwInput | undefined;

  constructor() {
    super();
    this.tab = "pages";
    this.group = "";
    this.path = "";
    this._query = "";
    this._meaning = false;
    this._asked = "";
    this._headings = [];
  }

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("keydown", this.#onSlash);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("keydown", this.#onSlash);
  }

  /** `/` goes to the search, unless it's typed into something. */
  readonly #onSlash = (event: KeyboardEvent) => {
    if (
      event.key !== "/" ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      typing(event)
    )
      return;

    event.preventDefault();
    this.#layout?.showSide();
    this.#search?.focus();
  };

  /** What's being searched for, as the results show it, or empty for none. */
  get #searched() {
    return (this._meaning ? this._asked : this._query).trim();
  }

  /** The side view's link for what's showing. */
  get #current() {
    if (this.path !== "") return wikiPageHref(this.path);

    if (this.group !== "") return wikiGroupHref(this.group);

    return {
      pages: wikiHref,
      gaps: wikiGapsHref,
      log: wikiLogHref,
      sent: wikiSentHref,
    }[this.tab];
  }

  /** The Sent row's chip: what's still to file, else what failed. */
  #sentChip(): Pick<NavItem, "chip" | "chipTone"> {
    const result = this.#entries.value;

    if (!AsyncResult.isSuccess(result)) return {};

    const toFile = result.value.filter(
      (entry) => entry.state === "queued" || entry.state === "filing",
    ).length;

    const failed = result.value.filter(
      (entry) => entry.state === "failed",
    ).length;

    if (toFile > 0) return { chip: `${toFile} to file`, chipTone: "accent" };

    return failed > 0 ? { chip: `${failed} failed`, chipTone: "danger" } : {};
  }

  /**
   * A page's row in the side view: its topic pages under it, and the open
   * page's headings after them.
   */
  #pageItem(
    page: Domain.WikiPage,
    pages: ReadonlyArray<Domain.WikiPage>,
    short: boolean,
  ): NavItem {
    const outline =
      page.path === this.path
        ? this._headings
            .filter((heading) => heading.level === 2)
            .map((heading) => ({
              label: heading.text,
              href: `#${heading.id}`,
              value: `${headingValue}${heading.id}`,
            }))
        : [];

    return {
      // A repository reads by its name under its owner's group
      label: short ? (page.title.split("/").at(-1) ?? page.title) : page.title,
      href: wikiPageHref(page.path),
      // No children reads as none, so it has no chevron
      children: [
        ...topicsOf(pages, page.path).map((topic) =>
          this.#pageItem(topic, pages, false),
        ),
        ...outline,
      ],
    };
  }

  #navItems(
    pages: ReadonlyArray<Domain.WikiPage>,
    groups: ReadonlyArray<WikiGroup>,
    gaps: number,
  ): ReadonlyArray<NavItem> {
    const chip = this.#sentChip();

    const digest = JSON.stringify([
      pages.map((page) => [page.path, page.title]),
      this.path,
      this._headings,
      chip,
      gaps,
    ]);

    const gapsItem: NavItem =
      gaps === 0
        ? { label: "Gaps", href: wikiGapsHref, icon: phCircleDashed }
        : {
            label: "Gaps",
            href: wikiGapsHref,
            icon: phCircleDashed,
            chip: `${gaps}`,
            chipTone: "warning",
          };

    return this.#items.of(digest, () => [
      { label: "Home", href: wikiHref, icon: phHouse },
      gapsItem,
      { label: "Log", href: wikiLogHref, icon: phClockCounterClockwise },
      { label: "Sent", href: wikiSentHref, icon: phPaperPlaneRight, ...chip },
      ...sections.flatMap((section) => {
        const inSection = groups.filter((group) => group.section === section);

        return inSection.length === 0
          ? []
          : [
              {
                label: sectionHeadings[section],
                heading: true,
                children: inSection.map((group) => ({
                  label: group.label,
                  href: wikiGroupHref(group.key),
                  icon: group.icon,
                  count: group.pages.length,
                  children: group.pages.map((page) =>
                    this.#pageItem(page, pages, group.section === "repos"),
                  ),
                })),
              },
            ];
      }),
    ]);
  }

  /** An outline row scrolls the page to its heading; any row closes the sheet. */
  readonly #onPick = (event: Event) => {
    const value = picked(event);

    if (value.startsWith(headingValue)) {
      event.preventDefault();
      this.#page?.scrollToHeading(value.slice(headingValue.length));
    }

    this.#layout?.closeSide();
  };

  readonly #onHeadings = (event: Event) => {
    const next = headingsOf(event);

    if (JSON.stringify(next) !== JSON.stringify(this._headings))
      this._headings = next;
  };

  /**
   * Keeps the search box, one callback for the loading and loaded wiki, so
   * the box that's left behind as the pages land doesn't clear the new one.
   */
  readonly #bindSearch = (element?: Element) => {
    this.#search = element instanceof GwInput ? element : undefined;
  };

  /** The search box and its switch, which don't wait for the pages. */
  #searchControls() {
    return html`<gw-input
        label="Search the wiki"
        label-hidden
        placeholder="Search the wiki  /"
        icon=${phMagnifyingGlass}
        .value=${this._query}
        ${ref(this.#bindSearch)}
        @input=${(event: Event) => {
          if (event.currentTarget instanceof GwInput)
            this._query = event.currentTarget.value;
        }}
        @keydown=${(event: KeyboardEvent) => {
          if (event.key === "Enter") this._asked = this._query;

          if (event.key === "Escape") {
            this._query = "";
            this._asked = "";
          }
        }}
      ></gw-input>
      <gw-switch
        label="By meaning"
        hint="What a question means, through QMD; press Enter"
        ?checked=${this._meaning}
        @change=${(event: Event) => {
          this._meaning =
            event.currentTarget instanceof GwCheckbox &&
            event.currentTarget.checked;
          this._asked = this._meaning ? this._query : "";
        }}
      ></gw-switch>`;
  }

  #side(
    pages: ReadonlyArray<Domain.WikiPage>,
    groups: ReadonlyArray<WikiGroup>,
    gaps: number,
  ) {
    return html`<div slot="side" class="side">
      ${this.#searchControls()}
      <gw-nav-list
        label="Wiki"
        storage-key="upkeep.wiki.nav"
        current=${this.#current}
        .items=${this.#navItems(pages, groups, gaps)}
        @pick=${this.#onPick}
      ></gw-nav-list>
    </div>`;
  }

  /** A repository's card: what it is, what it's built on and its gaps. */
  #repoCard(
    page: Domain.WikiPage,
    pages: ReadonlyArray<Domain.WikiPage>,
    known: ReadonlyMap<string, string>,
  ) {
    const titles = titlesOf(this.#titles, pages);

    const uses = usesOf(page).map(
      (use) => titles.get(use.path) ?? use.path.split("/").at(-1) ?? use.path,
    );

    const gaps = [page, ...topicsOf(pages, page.path)].flatMap(gapsIn).length;
    const line = summaryOf(page, known);

    return html`<a class="card" href=${wikiPageHref(page.path)}>
      <span class="card-title">${icon(phBooks)} ${page.title}</span>
      ${line === "" ? nothing : html`<p class="card-line">${inline(line, titles)}</p>`}
      <span class="chips">
        ${uses
          .slice(0, usesShown)
          .map((use) => html`<gw-chip size="xs">${use}</gw-chip>`)}
        ${
          uses.length > usesShown
            ? html`<gw-chip size="xs">+${uses.length - usesShown}</gw-chip>`
            : nothing
        }
        ${
          gaps === 0
            ? nothing
            : html`<gw-chip size="xs" tone="warning"
                >${gaps} ${gaps === 1 ? "gap" : "gaps"}</gw-chip
              >`
        }
      </span>
    </a>`;
  }

  /** A kind's card: how many sources it has and the first few. */
  #kindCard(group: WikiGroup) {
    const names = group.pages.slice(0, 5).map((page) => page.title);

    return html`<a class="card" href=${wikiGroupHref(group.key)}>
      <span class="card-title"
        >${icon(group.icon)} ${group.label}
        <span class="count">${group.pages.length}</span></span
      >
      <p class="card-line">
        ${names.join(" · ")}${group.pages.length > names.length ? " …" : ""}
      </p>
    </a>`;
  }

  /** The wiki's home: the repositories, the sources by kind and what changed lately. */
  #homeView(
    pages: ReadonlyArray<Domain.WikiPage>,
    groups: ReadonlyArray<WikiGroup>,
    gaps: number,
  ) {
    const known = summaries(pages);
    const repoPages = pages.filter(isRepoPage);
    const sources = groups.filter((group) => group.section === "sources");

    const sourceCount = sources.reduce(
      (total, group) => total + group.pages.length,
      0,
    );

    const log = pages.find((page) => page.path === "log");

    const recent =
      log === undefined ? [] : logEntries(log.body).toReversed().slice(0, 6);

    if (repoPages.length + sourceCount === 0)
      return empty(phBooks, "The wiki has no pages indexed yet.");

    return html`<p class="counts">
        ${repoPages.length}
        ${repoPages.length === 1 ? "repository" : "repositories"} ·
        ${sourceCount} ${sourceCount === 1 ? "source" : "sources"} ·
        <a href=${wikiGapsHref}
          >${gaps} ${gaps === 1 ? "gap" : "gaps"} to fill</a
        >
      </p>
      <h2 class="heading">Repositories</h2>
      <div class="cards">
        ${repoPages
          .toSorted((a, b) => a.title.localeCompare(b.title))
          .map((page) => this.#repoCard(page, pages, known))}
      </div>
      <h2 class="heading">Sources</h2>
      <div class="cards">${sources.map((group) => this.#kindCard(group))}</div>
      ${
        recent.length === 0
          ? nothing
          : html`<h2 class="heading">
                Recently <a class="more" href=${wikiLogHref}>The whole log</a>
              </h2>
              <div class="rows">
                ${recent.map(
                  (entry) =>
                    html`<a class="row" href=${wikiLogHref}>
                      <span class="row-main">
                        <span class="row-title"
                          >${entry.title}
                          ${
                            entry.type === ""
                              ? nothing
                              : html`<gw-chip size="xs">${entry.type}</gw-chip>`
                          }</span
                        >
                        <span class="row-meta"
                          >${entry.day === "" ? "" : shortDay(entry.day)}</span
                        >
                      </span>
                    </a>`,
                )}
              </div>`
      }`;
  }

  /** One group's pages as rows. */
  #groupView(
    pages: ReadonlyArray<Domain.WikiPage>,
    groups: ReadonlyArray<WikiGroup>,
  ) {
    const known = summaries(pages);
    const group = groups.find((each) => each.key === this.group);

    if (group === undefined)
      return empty(phBooks, "The wiki has no pages in this group.");

    return html`<h2 class="heading">
        ${group.label} <gw-chip size="small">${group.pages.length}</gw-chip>
      </h2>
      ${wikiRows(
        group.pages.map((page) =>
          wikiRow(page, summaryOf(page, known), titlesOf(this.#titles, pages)),
        ),
      )}`;
  }

  /** Every gap still to fill, a page at a time, the pages with most first. */
  #gapsView(pages: ReadonlyArray<Domain.WikiPage>) {
    const byPage = gapsOf(pages);
    const count = byPage.reduce((total, gaps) => total + gaps.length, 0);

    const heading = html`<h2 class="heading">
      Gaps <gw-chip size="small" tone="warning">${count}</gw-chip>
    </h2>`;

    if (count === 0)
      return html`${heading}${empty(phCircleDashed, "Every page says all it should.")}`;

    return html`${heading}
      <p class="counts">
        What the pages should say but nobody knows yet, marked
        <code>> [!TODO]</code>. Agents fill them as what they learn comes in.
      </p>
      ${byPage.map((gaps) => {
        const page = gaps[0]?.page;

        return page === undefined
          ? nothing
          : html`<h3 class="list-group">${page.title}</h3>
              <div class="rows">
                ${gaps.map(
                  (gap) =>
                    html`<a class="row" href=${wikiPageHref(page.path)}>
                      <span class="row-icon">${icon(phCircleDashed)}</span>
                      <span class="row-main">
                        <span class="gap-text"
                          >${inline(gap.text, titlesOf(this.#titles, pages))}</span
                        >
                        ${
                          gap.section === ""
                            ? nothing
                            : html`<span class="row-meta">${gap.section}</span>`
                        }
                      </span>
                    </a>`,
                )}
              </div>`;
      })}`;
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
  #logView(pages: ReadonlyArray<Domain.WikiPage>) {
    const log = pages.find((page) => page.path === "log");
    const entries = log === undefined ? [] : logEntries(log.body).toReversed();
    const heading = html`<h2 class="heading">Log</h2>`;

    if (entries.length === 0)
      return html`${heading}${empty(phClockCounterClockwise, "Nothing has been filed yet.")}`;

    const titles = titlesOf(this.#titles, pages);
    const days = Map.groupBy(entries, (entry) => entry.day);

    return html`${heading}
      <gw-stack>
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

  #sentView() {
    return html`<h2 class="heading">Sent</h2>
      ${view(
        this.#entries.value,
        (entries) =>
          entries.length === 0
            ? empty(
                phBooks,
                "Nothing has been sent for the wiki yet. Agents send entries with wiki_add.",
              )
            : html`<gw-stack gap="s">
                ${entries.map((entry) => this.#entry(entry))}
              </gw-stack>`,
        skeletonRows(4),
      )}`;
  }

  /**
   * What a search found: the pages it names first, as you type, then the
   * pages whose text matches, with the words around each match.
   */
  #results(pages: ReadonlyArray<Domain.WikiPage>, query: string) {
    const known = summaries(pages);
    const named = this._meaning ? [] : jumpTo(pages, query);
    const shown = new Set(named.map((page) => page.path));

    const jump =
      named.length === 0
        ? nothing
        : html`<h2 class="heading">Pages</h2>
            ${wikiRows(
              named.map((page) =>
                wikiRow(
                  page,
                  summaryOf(page, known),
                  titlesOf(this.#titles, pages),
                ),
              ),
            )}`;

    return html`${jump}
    ${view(
      this.#hits.value,
      (hits) => {
        const byPath = new Map(pages.map((page) => [page.path, page]));

        const found = hits.flatMap((hit) => {
          const page = byPath.get(hit.path);

          return page === undefined || shown.has(page.path)
            ? []
            : [wikiRow(page, hit.snippet, titlesOf(this.#titles, pages))];
        });

        return html`<h2 class="heading">
            ${named.length === 0 ? "Matching pages" : "Mentioned in"}
            <gw-chip size="small">${found.length}</gw-chip>
          </h2>
          ${
            found.length === 0
              ? empty(
                  phMagnifyingGlass,
                  named.length === 0
                    ? `No page mentions ${query}.`
                    : `No other page mentions ${query}.`,
                )
              : wikiRows(found)
          }`;
      },
      html`<h2 class="heading">
          ${named.length === 0 ? "Matching pages" : "Mentioned in"}
          <gw-chip size="small" loading></gw-chip>
        </h2>
        ${skeletonRows(4)}`,
    )}`;
  }

  #content(
    pages: ReadonlyArray<Domain.WikiPage>,
    groups: ReadonlyArray<WikiGroup>,
    gaps: number,
  ) {
    const query = this.#searched;

    if (this._meaning && query === "" && this._query.trim() !== "")
      return html`<p class="meta">Press Enter to search by meaning.</p>`;

    if (query !== "") return this.#results(pages, query);

    if (this.path !== "") {
      return html`<upkeep-wiki-page
        .path=${this.path}
        .pages=${pages}
        .titles=${titlesOf(this.#titles, pages)}
        .tracked=${trackedOf(this.#repos.value)}
        @headings=${this.#onHeadings}
        ${ref((element) => {
          this.#page = element instanceof UpkeepWikiPage ? element : undefined;
        })}
      ></upkeep-wiki-page>`;
    }

    switch (this.tab) {
      case "gaps":
        return this.#gapsView(pages);
      case "log":
        return this.#logView(pages);
      case "sent":
        return this.#sentView();
      case "pages":
        return this.group === ""
          ? this.#homeView(pages, groups, gaps)
          : this.#groupView(pages, groups);
    }
  }

  /**
   * The wiki while its pages load: the search as it'll be, rows for the nav,
   * and the shape of what the page shows, its cards, a page's text or rows.
   */
  #loading() {
    const content =
      this.path !== ""
        ? html`<gw-skeleton-lines lines="8"></gw-skeleton-lines>`
        : this.tab === "pages" && this.group === ""
          ? html`<p class="counts"><gw-skeleton-text></gw-skeleton-text></p>
              <h2 class="heading">Repositories</h2>
              <div class="cards">
                ${Array.from(
                  { length: 4 },
                  () =>
                    html`<div class="card">
                      <gw-skeleton-text></gw-skeleton-text>
                      <gw-skeleton-lines lines="2"></gw-skeleton-lines>
                      <span class="chips"
                        ><gw-chip size="xs" loading></gw-chip
                        ><gw-chip size="xs" loading></gw-chip
                      ></span>
                    </div>`,
                )}
              </div>`
          : skeletonRows(6);

    return html`<gw-side-layout label="Wiki" aria-busy="true">
      <div slot="side" class="side">
        ${this.#searchControls()} ${skeletonRows(8)}
      </div>
      ${content}
    </gw-side-layout>`;
  }

  override render() {
    return html`<gw-stack gap="l">
      <gw-page-header
        heading="Wiki"
        description="What's known about each codebase and everything it's built on"
      ></gw-page-header>
      ${view(
        this.#pages.value,
        (pages) => {
          const groups = groupsOf(pages);

          const gaps = gapsOf(pages).reduce(
            (total, each) => total + each.length,
            0,
          );

          return html`<gw-side-layout
            label="Wiki"
            ${ref((element) => {
              this.#layout =
                element instanceof GwSideLayout ? element : undefined;
            })}
          >
            ${this.#side(pages, groups, gaps)}
            ${this.#content(pages, groups, gaps)}
          </gw-side-layout>`;
        },
        this.#loading(),
      )}
      <p class="muted">
        The <a href=${jobHref("wiki")}>wiki job</a> files what's sent into the
        wiki's pages in the notes vault, the
        <a href=${jobHref("wiki-survey")}>wiki survey</a> writes each
        repository's pages from its code, and both index them here.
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
