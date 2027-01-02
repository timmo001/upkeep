/**
 * The wiki sheet, `<upkeep-wiki>`: the pages the wiki knows, in a wide sheet
 * (about three quarters of the window up to a cap) still over the page. Every page is a row on the left, grouped by what
 * it is (repositories, sources, coordinators and so on) with a search over
 * titles, summaries and paths, and the one picked is on the right, read with
 * `wiki.page` as its Markdown on Groundwork's `gw-markdown`, with the
 * decisions recorded on it. A wide screen opens on the page the link names,
 * else the first in the list; a narrow one shows the list, and the page as one of its
 * own with a chevron back (`Picked` keeps the history, Esc and focus).
 * It's the shell's own, as the About popover's knowledge list and the command
 * menu both open pages here, with `open({ area: "wiki", params: { path } })`.
 */
import { ContextConsumer } from "@lit/context";
import { WikiPath } from "@upkeep/api/ids";
import type { IndexEntry, Page, PageKind } from "@upkeep/api/wiki/Schema";
import * as Wiki from "@upkeep/api/wiki/Service";
import { Effect, Fiber, Option, Schema } from "effect";
import { css, html, LitElement, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import { phCaretLeft, phMagnifyingGlass } from "../icons.ts";
import { valueOf } from "../search/sheet.ts";
import { openContext, remoteContext } from "./contexts.ts";
import { followGithubLink } from "./github-link.ts";
import { Picked, within } from "./picked.ts";
import "@timmo001/groundwork-ui/define/gw-split-layout.ts";
import { splitLayoutStyles } from "./split-pages.ts";

type Listing =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly entries: ReadonlyArray<IndexEntry> }
  | { readonly kind: "failed" };

type Shown =
  | { readonly kind: "none" }
  | { readonly kind: "loading"; readonly path: WikiPath }
  | { readonly kind: "page"; readonly path: WikiPath; readonly page: Page }
  | { readonly kind: "missing"; readonly path: WikiPath }
  | { readonly kind: "failed"; readonly path: WikiPath };

/** The groups the list has, in the order it shows them. */
const kinds: ReadonlyArray<{
  readonly id: PageKind;
  readonly heading: string;
}> = [
  { id: "repo", heading: "Repositories" },
  { id: "source", heading: "Sources" },
  { id: "coordinator", heading: "Coordinators" },
  { id: "automation", heading: "Automations" },
  { id: "machine", heading: "Machines" },
  { id: "interests", heading: "Interests" },
  { id: "note", heading: "Notes" },
];

/** What the query matches: a page's title, summary or path. */
const matches = (entry: IndexEntry, query: string) => {
  const wanted = query.trim().toLowerCase();

  return (
    wanted === "" ||
    [entry.title, entry.summary, entry.path].some((text) =>
      text.toLowerCase().includes(wanted),
    )
  );
};

export class WikiSheet extends LitElement {
  static override readonly properties = {
    listing: { state: true },
    shown: { state: true },
    query: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: flex;
      flex: 1 1 auto;
      flex-direction: column;
      min-height: 0;
      padding: 0;
      color: var(--gw-color-text-primary);
    }

    :host([data-bottom]) {
      flex: none;
      block-size: var(
        --gw-sheet-body-height,
        calc(min(var(--gw-sheet-height, 85vh), 100dvh) - 3.5rem)
      );
    }

    ${splitLayoutStyles}

    .list {
      display: flex;
      flex-direction: column;
      block-size: 100%;
      min-height: 0;
    }

    .bar {
      display: flex;
      flex: none;
      gap: var(--gw-space-2);
      align-items: center;
      padding: var(--gw-space-2) var(--gw-space-3);
      border-block-end: var(--gw-border-width) solid
        var(--gw-color-border-quiet);
    }

    .bar gw-input {
      flex: 1;
      min-width: 0;
    }

    .count {
      flex: none;
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-s);
    }

    .rows {
      flex: 1;
      min-height: 0;
      margin: 0;
      padding: 0 0 var(--gw-space-4);
      overflow: hidden auto;
      overscroll-behavior: contain;
      list-style: none;
    }

    .heading {
      position: sticky;
      inset-block-start: 0;
      z-index: 1;
      padding: var(--gw-space-1) var(--gw-space-3);
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-xs);
      font-weight: var(--gw-font-weight-strong);
      letter-spacing: 0.04em;
      text-transform: uppercase;
      background: var(--gw-color-surface-overlay);
      border-block-end: var(--gw-border-width) solid
        var(--gw-color-border-quiet);
    }

    .row {
      display: grid;
      gap: var(--gw-space-1);
      min-height: var(--gw-target-min, 2.25rem);
      padding: var(--gw-space-2) var(--gw-space-3);
      cursor: pointer;
      border-block-end: var(--gw-border-width) solid
        var(--gw-color-border-quiet);
    }

    .row:hover {
      background: var(--gw-color-fill-neutral-hovered);
    }

    .row[aria-current="true"] {
      background: var(--gw-color-fill-accent-quiet);
    }

    .row:focus-visible {
      outline: var(--gw-focus-width) solid var(--gw-color-focus);
      outline-offset: calc(-1 * var(--gw-focus-width));
    }

    .title {
      color: var(--gw-color-text-strong);
      overflow-wrap: anywhere;
    }

    .muted {
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-s);
    }

    .detail {
      block-size: 100%;
      min-height: 0;
      overflow: hidden auto;
      overscroll-behavior: contain;
      padding-block: var(--gw-space-3) var(--gw-space-4);
    }

    .back {
      margin-block-end: var(--gw-space-2);
    }

    h2,
    h3 {
      margin-block: 0 var(--gw-space-2);
      color: var(--gw-color-text-strong);
    }

    gw-alert,
    gw-empty-state,
    gw-skeleton-lines {
      margin: var(--gw-space-3);
    }
  `;

  declare private listing: Listing;
  declare private shown: Shown;
  declare private query: string;

  private loadingList: Fiber.Fiber<void> | undefined;
  private loadingPage: Fiber.Fiber<void> | undefined;

  /** The page the sheet was read for, so a redraw doesn't read it again. */
  private shownFor: string | undefined;

  /** The jump this sheet last took its page from, so a Back to the list isn't read as that jump again. */
  private handled: unknown;

  private sheet: GwSheet | null = null;

  private readonly picked = new Picked(this, {
    param: "path",
    sheet: "wiki",
    mark: "upkeepWikiFromList",
    widthKey: "upkeep.wiki.list.width",
    row: (path) => this.rowOf(path),
    list: () => within(this, ".rows"),
    enter: () => within(this, "[data-back]"),
  });

  private readonly remote = new ContextConsumer(this, {
    context: remoteContext,
    subscribe: true,
    callback: () => {
      this.loadList();
      this.requestUpdate();
    },
  });

  private readonly open = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
    callback: () => this.requestUpdate(),
  });

  constructor() {
    super();
    this.listing = { kind: "loading" };
    this.shown = { kind: "none" };
    this.query = "";
    this.addEventListener("keydown", this.onKey);
  }

  override connectedCallback() {
    super.connectedCallback();
    const sheet = this.closest("gw-sheet");

    this.sheet = sheet instanceof GwSheet ? sheet : null;
    this.sheet?.addEventListener("keydown", this.onSheetKey);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.sheet?.removeEventListener("keydown", this.onSheetKey);

    for (const fiber of [this.loadingList, this.loadingPage])
      if (fiber !== undefined) void Effect.runFork(Fiber.interrupt(fiber));

    this.loadingList = undefined;
    this.loadingPage = undefined;
    this.shownFor = undefined;

    // The address names the page only while its sheet is open
    const url = new URL(location.href);

    if (url.searchParams.get("sheet") !== "wiki") {
      url.searchParams.delete("path");
      history.replaceState(history.state, "", url);
    }
  }

  private rowOf(path: string) {
    const found = this.renderRoot.querySelector(`[data-wiki-row="${path}"]`);

    return found instanceof HTMLElement ? found : undefined;
  }

  /** The pages the query leaves, grouped as the list shows them. */
  private groups() {
    const entries = this.listing.kind === "ready" ? this.listing.entries : [];

    return kinds.flatMap((kind) => {
      const found = entries
        .filter((entry) => entry.kind === kind.id && matches(entry, this.query))
        .toSorted((a, b) => a.title.localeCompare(b.title));

      return found.length === 0 ? [] : [{ ...kind, entries: found }];
    });
  }

  /** Every page the query leaves, in the order the list shows them. */
  private paths() {
    return this.groups().flatMap((group) =>
      group.entries.map((entry): string => entry.path),
    );
  }

  /** The row a Tab into the list lands on: the one picked, else the first. */
  private tabbable() {
    const paths = this.paths();

    return paths.find((path) => path === this.picked.selected) ?? paths[0];
  }

  private loadList() {
    const remote = this.remote.value;

    if (remote === undefined || this.loadingList !== undefined) return;

    this.loadingList = remote.runFork(
      Effect.flatMap(Wiki.Service, (wiki) => wiki.index()).pipe(
        Effect.tap((entries) =>
          Effect.sync(() => {
            this.listing = { kind: "ready", entries };
          }),
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
            this.listing = { kind: "failed" };
          }),
        ),
        Effect.asVoid,
      ),
    );
  }

  /** Reads the page picked, the first time it is picked. */
  private loadPage(path: WikiPath | undefined) {
    const remote = this.remote.value;

    if (remote === undefined || this.shownFor === (path ?? "")) return;

    this.shownFor = path ?? "";

    if (this.loadingPage !== undefined)
      void Effect.runFork(Fiber.interrupt(this.loadingPage));

    this.loadingPage = undefined;

    if (path === undefined) {
      this.shown = { kind: "none" };

      return;
    }

    this.shown = { kind: "loading", path };

    const show = (shown: Shown) => {
      this.shown = shown;
    };

    this.loadingPage = remote.runFork(
      Effect.flatMap(Wiki.Service, (wiki) => wiki.page({ path })).pipe(
        Effect.match({
          onSuccess: (page) => show({ kind: "page", path, page }),
          onFailure: () => show({ kind: "missing", path }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() => show({ kind: "failed", path })),
        ),
      ),
    );
  }

  private readonly onKey = (event: KeyboardEvent) => {
    const inSearch = event
      .composedPath()
      .some(
        (target) =>
          target instanceof HTMLElement &&
          target.dataset["search"] !== undefined,
      );

    if (event.key === "Escape") {
      // In the search Esc clears it first, then the sheet closes
      if (inSearch && this.query !== "") {
        event.preventDefault();
        event.stopPropagation();
        this.query = "";

        return;
      }

      this.picked.escape(event);

      return;
    }

    if (event.key === "Enter" || event.key === " ") {
      const row = event
        .composedPath()
        .find(
          (target) =>
            target instanceof HTMLElement &&
            target.dataset["wikiRow"] !== undefined,
        );

      if (row instanceof HTMLElement) {
        event.preventDefault();
        this.picked.pick(row.dataset["wikiRow"] ?? "");
      }

      return;
    }

    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;

    const paths = this.paths();

    const from = event
      .composedPath()
      .find(
        (target) =>
          target instanceof HTMLElement &&
          target.dataset["wikiRow"] !== undefined,
      );

    if (from instanceof HTMLElement) {
      const at = paths.indexOf(from.dataset["wikiRow"] ?? "");
      const next = paths[at + (event.key === "ArrowDown" ? 1 : -1)];

      event.preventDefault();

      if (next !== undefined) this.rowOf(next)?.focus();
    } else if (inSearch && event.key === "ArrowDown") {
      event.preventDefault();
      this.rowOf(paths[0] ?? "")?.focus();
    }
  };

  /** Keys from the sheet's own header (its close button), which are outside this element. */
  private readonly onSheetKey = (event: KeyboardEvent) => {
    if (!event.composedPath().includes(this)) this.onKey(event);
  };

  override willUpdate() {
    const target = this.open.value?.target;

    // A jump to a page: it is the one picked
    if (target?.area === "wiki" && target !== this.handled) {
      this.handled = target;

      if (target.params.path !== undefined)
        this.picked.pick(target.params.path);
    }

    // A wide screen always has one to show: the first in the list
    if (
      this.picked.selected === undefined &&
      !this.picked.narrow &&
      this.listing.kind === "ready"
    )
      this.picked.select(this.paths()[0]);

    this.loadPage(
      Option.getOrUndefined(
        Schema.decodeUnknownOption(WikiPath)(this.picked.selected),
      ),
    );
  }

  override updated() {
    this.toggleAttribute("data-narrow", this.picked.narrow);
    this.dataset["page"] = this.picked.narrow ? this.picked.page : "split";
  }

  private rowsView() {
    const listing = this.listing;

    switch (listing.kind) {
      case "loading":
        return html`<gw-skeleton-lines
          lines="6"
          aria-busy="true"
          aria-label="Loading the wiki"
        ></gw-skeleton-lines>`;
      case "failed":
        return html`<gw-alert tone="danger" urgent
          >The server didn't answer for the wiki.</gw-alert
        >`;
      case "ready": {
        const groups = this.groups();

        return groups.length === 0
          ? html`<gw-empty-state heading="No pages"
              >${
                this.query === ""
                  ? "The wiki has no pages yet."
                  : "No page matches that search."
              }</gw-empty-state
            >`
          : html`<ul class="rows" data-rows>
              ${repeat(
                groups,
                (group) => group.id,
                (group) =>
                  html`<li
                      class="heading"
                      role="presentation"
                      data-heading=${group.id}
                    >
                      ${group.heading} · ${group.entries.length}
                    </li>
                    ${repeat(
                      group.entries,
                      (entry) => entry.path,
                      (entry) =>
                        html`<li
                          class="row"
                          data-wiki-row=${entry.path}
                          aria-current=${
                            this.picked.selected === entry.path
                              ? "true"
                              : "false"
                          }
                          tabindex=${this.tabbable() === entry.path ? 0 : -1}
                          @click=${() => this.picked.pick(entry.path)}
                        >
                          <span class="title">${entry.title}</span>
                          ${
                            entry.summary === ""
                              ? nothing
                              : html`<span class="muted"
                                  >${entry.summary}</span
                                >`
                          }
                        </li>`,
                    )}`,
              )}
            </ul>`;
      }
    }
  }

  private pageView() {
    const shown = this.shown;

    switch (shown.kind) {
      case "none":
        return html`<gw-empty-state heading="No page open"
          >Pick a page from the list, or open one from a coordinator's knowledge
          list or the command menu.</gw-empty-state
        >`;
      case "loading":
        return html`<gw-skeleton-lines
          lines="6"
          aria-busy="true"
          aria-label=${`Loading ${shown.path}`}
        ></gw-skeleton-lines>`;
      case "missing":
        return html`<gw-alert tone="warning"
          >${shown.path} isn't in the wiki.</gw-alert
        >`;
      case "failed":
        return html`<gw-alert tone="danger" urgent
          >The server didn't answer for ${shown.path}.</gw-alert
        >`;
      case "page":
        // A page that opens with its own H1 already says its title
        return html`<article
          data-path=${shown.path}
          @click=${(event: Event) => followGithubLink(event, this.open.value)}
        >
          ${
            /^\s*#\s/.test(shown.page.markdown)
              ? nothing
              : html`<h2>${shown.page.entry.title}</h2>`
          }
          <gw-markdown .content=${shown.page.markdown}></gw-markdown>
          ${
            shown.page.decisions.length === 0
              ? nothing
              : html`<h3>Decisions</h3>
                  <ul>
                    ${shown.page.decisions.map(
                      (decision) => html`<li>${decision.heading}</li>`,
                    )}
                  </ul>`
          }
        </article>`;
    }
  }

  override render() {
    const count = this.groups().reduce(
      (sum, group) => sum + group.entries.length,
      0,
    );

    return html`<gw-split-layout
      page=${this.picked.page}
      storage-key="upkeep.wiki.list.width"
      list-label="Wiki pages"
      detail-label="Wiki page"
      @back=${this.picked.onBack}
      @before-focus=${this.picked.onBeforeFocus}
      @toggle=${this.picked.leaving.onToggle}
    >
      <div class="list" slot="list" data-list>
        <div class="bar">
          <gw-input
            size="small"
            type="search"
            label="Search the wiki"
            label-hidden
            placeholder="Search"
            icon=${phMagnifyingGlass}
            data-search
            .value=${this.query}
            @input=${(event: Event) => {
              this.query = valueOf(event);
            }}
          ></gw-input>
          <span class="count" data-count role="status">${count}</span>
        </div>
        ${this.rowsView()}
      </div>
      <div class="detail" slot="detail" data-detail>
        ${this.picked.draw(
          html`${
            this.picked.narrow
              ? html`<gw-button
                  class="back"
                  size="small"
                  appearance="plain"
                  variant="neutral"
                  labels="hide"
                  label="Back to the wiki"
                  title="Back to the wiki"
                  icon=${phCaretLeft}
                  data-back
                  @click=${() => this.picked.back()}
                  >Back to the wiki</gw-button
                >`
              : nothing
          }
          ${this.pageView()}`,
        )}
      </div>
    </gw-split-layout>`;
  }
}

if (customElements.get("upkeep-wiki") === undefined)
  customElements.define("upkeep-wiki", WikiSheet);
