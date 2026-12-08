/**
 * `upkeep-wiki`: the wiki of what's been learned from outside sources and the
 * decisions on them, as a knowledge base. A side view down the left holds
 * the search, then All pages, Log and Sent, then the sources by kind and the
 * repositories by owner, each folding open to its pages, with the open
 * page's headings under it; on a phone it opens as a sheet from Browse.
 * Beside it is what that picks: every page or one group's as rows, the
 * filing log newest first, what was sent and how the `wiki` job filed each,
 * a page of its own, or what a search found. The pages live in the notes
 * vault.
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
  wikiGroupHref,
  wikiHref,
  wikiLogHref,
  wikiPageHref,
  wikiSentHref,
} from "./hrefs.ts";
import {
  phBooks,
  phClockCounterClockwise,
  phMagnifyingGlass,
  phPaperPlaneRight,
  phSquaresFour,
} from "./icons.ts";
import {
  empty,
  externalLink,
  Kept,
  shared,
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
  groupsOf,
  type LogEntry,
  logEntries,
  ownPages,
  summaries,
  summaryOf,
  titlesOf,
  type WikiGroup,
} from "./wiki.ts";
import { wikiRow, wikiRows, wikiRowStyles } from "./wiki-row.ts";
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
  sources: "Sources",
  repos: "Repositories",
  other: "Other",
} as const;

/** What an outline row's `value` starts with, before its heading's id. */
const headingValue = "heading:";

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

  /** What's being searched for, as the results show it, or empty for none. */
  get #searched() {
    return (this._meaning ? this._asked : this._query).trim();
  }

  /** The side view's link for what's showing. */
  get #current() {
    if (this.path !== "") return wikiPageHref(this.path);

    if (this.group !== "") return wikiGroupHref(this.group);

    return { pages: wikiHref, log: wikiLogHref, sent: wikiSentHref }[this.tab];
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

  /** A page's row in the side view, with the open page's headings under it. */
  #pageItem(page: Domain.WikiPage, group: WikiGroup): NavItem {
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
      label:
        group.section === "repos"
          ? (page.title.split("/").at(-1) ?? page.title)
          : page.title,
      href: wikiPageHref(page.path),
      // No headings reads as no children, so it has no chevron
      children: outline,
    };
  }

  #navItems(
    groups: ReadonlyArray<WikiGroup>,
    count: number,
  ): ReadonlyArray<NavItem> {
    const chip = this.#sentChip();

    const digest = JSON.stringify([
      groups.map((group) => [group.key, group.pages.map((page) => page.title)]),
      this.path,
      this._headings,
      chip,
    ]);

    return this.#items.of(digest, () => [
      { label: "All pages", href: wikiHref, icon: phSquaresFour, count },
      { label: "Log", href: wikiLogHref, icon: phClockCounterClockwise },
      { label: "Sent", href: wikiSentHref, icon: phPaperPlaneRight, ...chip },
      ...(["sources", "repos", "other"] as const).flatMap((section) => {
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
                    this.#pageItem(page, group),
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

  #side(groups: ReadonlyArray<WikiGroup>, count: number) {
    return html`<div slot="side" class="side">
      <gw-input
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
        hint="What a question means, through QMD; press Enter"
        ?checked=${this._meaning}
        @change=${(event: Event) => {
          this._meaning =
            event.currentTarget instanceof GwCheckbox &&
            event.currentTarget.checked;
          this._asked = this._meaning ? this._query : "";
        }}
      ></gw-switch>
      <gw-nav-list
        label="Wiki"
        storage-key="upkeep.wiki.nav"
        current=${this.#current}
        .items=${this.#navItems(groups, count)}
        @pick=${this.#onPick}
      ></gw-nav-list>
    </div>`;
  }

  /** Every page, or one group's, as rows under their section's heading. */
  #pagesView(
    pages: ReadonlyArray<Domain.WikiPage>,
    groups: ReadonlyArray<WikiGroup>,
  ) {
    const known = summaries(pages);

    const row = (page: Domain.WikiPage) =>
      wikiRow(page, summaryOf(page, known));

    if (this.group !== "") {
      const group = groups.find((each) => each.key === this.group);

      if (group === undefined)
        return empty(phBooks, "The wiki has no pages in this group.");

      return html`<h2 class="heading">
          ${group.label} <gw-chip size="small">${group.pages.length}</gw-chip>
        </h2>
        ${wikiRows(group.pages.map(row))}`;
    }

    const count = groups.reduce(
      (total, group) => total + group.pages.length,
      0,
    );

    if (count === 0)
      return empty(phBooks, "The wiki has no pages indexed yet.");

    return html`<h2 class="heading">
        All pages <gw-chip size="small">${count}</gw-chip>
      </h2>
      ${(["sources", "repos", "other"] as const).map((section) => {
        const inSection = groups
          .filter((group) => group.section === section)
          .flatMap((group) => group.pages);

        return inSection.length === 0
          ? nothing
          : html`<h3 class="list-group">${sectionHeadings[section]}</h3>
              ${wikiRows(inSection.map(row))}`;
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
      ${view(this.#entries.value, (entries) =>
        entries.length === 0
          ? empty(
              phBooks,
              "Nothing has been sent for the wiki yet. Agents send entries with wiki_add.",
            )
          : html`<gw-stack gap="s">
              ${entries.map((entry) => this.#entry(entry))}
            </gw-stack>`,
      )}`;
  }

  /** The pages matching the search, as rows with the words around each match. */
  #results(pages: ReadonlyArray<Domain.WikiPage>, query: string) {
    return view(this.#hits.value, (hits) => {
      const byPath = new Map(pages.map((page) => [page.path, page]));

      const found = hits.flatMap((hit) => {
        const page = byPath.get(hit.path);

        return page === undefined ? [] : [wikiRow(page, hit.snippet)];
      });

      return html`<h2 class="heading">
          Matching pages <gw-chip size="small">${found.length}</gw-chip>
        </h2>
        ${
          found.length === 0
            ? empty(phMagnifyingGlass, `No page mentions ${query}.`)
            : wikiRows(found)
        }`;
    });
  }

  #content(
    pages: ReadonlyArray<Domain.WikiPage>,
    groups: ReadonlyArray<WikiGroup>,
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
      case "log":
        return this.#logView(pages);
      case "sent":
        return this.#sentView();
      case "pages":
        return this.#pagesView(pages, groups);
    }
  }

  override render() {
    return html`<gw-stack gap="l">
      <gw-page-header
        heading="Wiki"
        description="What agents and you learned from outside sources, and the decisions on them"
      ></gw-page-header>
      ${view(this.#pages.value, (pages) => {
        const groups = groupsOf(pages);
        const count = pages.filter((page) => !ownPages.has(page.path)).length;

        return html`<gw-side-layout
          label="Wiki"
          ${ref((element) => {
            this.#layout =
              element instanceof GwSideLayout ? element : undefined;
          })}
        >
          ${this.#side(groups, count)} ${this.#content(pages, groups)}
        </gw-side-layout>`;
      })}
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
