/**
 * The rows of a wide sheet's list (`wide` in the registry), beside the picked
 * row's detail in `gw-split-layout`, which lays the two out and makes them
 * pages on a narrow screen.
 *
 * `PickedRow` is what the app keeps in each: which row is picked (in the
 * address as `?<param>=`), its history entries, the keys along the rows, and
 * the row the focus comes back to. A host draws its own rows, which carry
 * `data-open="<id>"` on the element that is pressed to pick them, and puts its
 * own list and detail in `render`.
 *
 * On a narrow screen picking a row adds a history entry, so Back, the
 * chevron and Escape return to the list with the focus on its row; on a wide
 * one it writes over the entry, so the arrow keys never add one.
 */
import { sheetQuery } from "@timmo001/groundwork-ui/adaptive.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-split-layout.ts";
import { GwSplitLayout } from "@timmo001/groundwork-ui/gw-split-layout.ts";
import { Option, Schema } from "effect";
import {
  css,
  html,
  type LitElement,
  nothing,
  type ReactiveController,
  type TemplateResult,
} from "lit";
import { phCaretLeft } from "../icons.ts";
import { isKey, stepped } from "./stops.ts";
import { pushDetail, pushRow } from "./entry.ts";
import {
  carryWidth,
  Leaving,
  pagedQuery,
  splitLayoutStyles,
} from "./split-pages.ts";

/** What a detail page leaves on its history entry, so Back returns to the list. */
const fromList = "upkeepListPushed";

const pushedByList = () =>
  Option.isSome(
    Schema.decodeUnknownOption(
      Schema.Struct({ [fromList]: Schema.Literal(true) }),
    )(history.state),
  );

export interface PickedRowOptions<Id extends string> {
  /**
   * The sheet in the address while the host is open, which keeps the picked
   * row in it. A host that is a tab of a sheet has none: its row leaves the
   * address as soon as the tab does.
   */
  readonly sheet: string | undefined;
  /** The address's own name for the picked row. */
  readonly param: string;
  /** The list's width is kept on this device under this key. */
  readonly widthKey: string;
  /** What the list and the detail hold, which names their panes. */
  readonly listLabel: string;
  readonly detailLabel: string;
  readonly decode: (raw: string | null) => Id | undefined;
  /** Brings a row the list doesn't draw (a virtualised one) into view, so the keys and the focus can reach it. */
  readonly reveal?: (id: string) => void;
  /** Whether a row is on show, so the keys skip rows the list holds but hides (inside a folded group). */
  readonly shown?: (id: string) => boolean;
  /**
   * Whether the page swap on a narrow screen travels, which it does unless this
   * is `false`. The Log's virtualised list sets it off: with it the page hung
   * when the window resized mid-transition.
   */
  readonly transition?: boolean;
}

export class PickedRow<Id extends string> implements ReactiveController {
  /** The row whose detail is shown, which is the address's. */
  selected: Id | undefined;
  narrow: boolean;
  /** The row the keys last reached, which a Tab into the list lands on. */
  cursor: string | undefined;
  /** The rows the keys reach, in the order they are drawn: the host sets them as it renders. */
  stops: ReadonlyArray<string> = [];
  /**
   * The host sets this while its list is a board that wants the whole sheet:
   * with nothing picked the list takes the full width, picking a card opens
   * the detail beside it (the board narrows to make room), and Escape closes
   * the detail again, on a wide screen as on a narrow one.
   */
  listAlone = false;
  /** The list's width in rem before anyone has resized it, where the host wants another than the shared one (a board wants more than a list). */
  listFallbackRem: number | undefined;

  private returnTo: string | undefined;
  private listScroll = { top: 0, left: 0 };
  private focusBack = false;
  /** The screen changed shape with a row open, which can leave the list at its top. */
  private resized = false;
  private readonly leaving: Leaving;

  private readonly screen = window.matchMedia(pagedQuery);
  private readonly bottom = window.matchMedia(sheetQuery());

  constructor(
    private readonly host: LitElement,
    private readonly options: PickedRowOptions<Id>,
  ) {
    host.addController(this);
    this.selected = this.addressed();
    this.narrow = this.screen.matches;
    this.cursor = undefined;
    carryWidth(options.widthKey);
    this.leaving = new Leaving(host);
    host.addEventListener("keydown", this.onEscape);
  }

  /** What the address says is picked. */
  private addressed() {
    return this.options.decode(
      new URL(location.href).searchParams.get(this.options.param),
    );
  }

  hostConnected() {
    this.screen.addEventListener("change", this.onScreen);
    this.bottom.addEventListener("change", this.onScreen);
    window.addEventListener("popstate", this.onPop);
    this.onScreen();
  }

  hostDisconnected() {
    this.screen.removeEventListener("change", this.onScreen);
    this.bottom.removeEventListener("change", this.onScreen);
    window.removeEventListener("popstate", this.onPop);

    // The address names the row only while its sheet is open
    const url = new URL(location.href);

    if (
      this.options.sheet === undefined ||
      url.searchParams.get("sheet") !== this.options.sheet
    ) {
      url.searchParams.delete(this.options.param);
      history.replaceState(history.state, "", url);
    }
  }

  hostUpdated() {
    this.host.dataset["selected"] = this.selected ?? "";
    this.host.dataset["page"] = this.narrow
      ? this.selected === undefined
        ? "list"
        : "detail"
      : "split";

    // A link in the detail went to another row: the focus stays on its page
    if (this.focusBack && this.narrow && this.selected !== undefined) {
      this.focusBack = false;
      this.found("[data-back]")?.focus();
    }
  }

  private readonly onScreen = () => {
    this.resized = this.selected !== undefined;
    this.narrow = this.screen.matches;
    this.host.toggleAttribute("data-bottom", this.bottom.matches);
    this.host.requestUpdate();
  };

  /** Back and Forward: the address says which is picked, and the history entry already is. */
  private readonly onPop = () => {
    const { sheet } = this.options;

    // A sheet on its way out keeps what it showed
    if (
      sheet !== undefined &&
      new URL(location.href).searchParams.get("sheet") !== sheet
    )
      return;

    const asked = this.addressed();

    if (asked !== this.selected) this.show(asked);
  };

  /**
   * The layout takes Escape in the detail. A board's detail closes from the
   * board too, before the sheet hears the key.
   */
  private readonly onEscape = (event: KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      !this.listAlone ||
      this.selected === undefined
    )
      return;

    event.preventDefault();
    event.stopPropagation();
    this.back();
  };

  /** The element in the host that matches, for the keys and focus to reach it. */
  found(selector: string) {
    const found = this.host.renderRoot.querySelector(selector);

    return found instanceof HTMLElement ? found : undefined;
  }

  /** What picking or leaving a row shows, noting where to come back to while the list is out of sight or narrowed. */
  private show(id: Id | undefined) {
    if (this.selected === undefined) this.resized = false;

    if (this.narrow || this.listAlone) {
      if (id === undefined) this.returnTo = this.selected;
      else {
        const list = this.found(".scroll");

        this.listScroll = {
          top: list?.scrollTop ?? this.listScroll.top,
          left: list?.scrollLeft ?? this.listScroll.left,
        };
      }

      // Coming from the list, the layout puts the focus on the page itself
      this.focusBack =
        this.narrow && id !== undefined && this.selected !== undefined;
    }

    this.selected = id;
    this.host.requestUpdate();
  }

  private readonly onBack = (event: Event) => {
    if (event.target !== event.currentTarget) return;

    event.preventDefault();
    this.back();
  };

  /** The layout is about to move the focus: back on the list it goes to the row, which a board also scrolls back to. */
  private readonly onBeforeFocus = (
    event: CustomEvent<{ readonly page: "list" | "detail" }>,
  ) => {
    const layout = event.currentTarget;

    if (!(layout instanceof GwSplitLayout) || event.target !== layout) return;

    if (event.detail.page === "detail") {
      // A board keeps the focus on the card that opened the detail beside it
      if (!layout.paged) event.preventDefault();

      return;
    }

    event.preventDefault();

    const id = this.returnTo;

    if (id === undefined) return;

    this.returnTo = undefined;
    this.cursor = id;
    this.host.requestUpdate();

    // Out of sight behind the detail, the list kept its own place, unless the
    // screen changed shape: then the row is brought back into view
    if (layout.paged) {
      if (this.resized) this.focusOpen(id);
      else this.focusInPlace(id);

      return;
    }

    const list = this.found(".scroll");

    if (list !== undefined) {
      list.scrollTop = this.listScroll.top;
      list.scrollLeft = this.listScroll.left;
    }

    this.focusOpen(id);
  };

  /** The focus on a row without the list moving. A virtualised list may no longer draw it: the first row on show takes it then. */
  private focusInPlace(id: string) {
    const scroller = this.found(".scroll");
    const top = scroller?.getBoundingClientRect().top ?? 0;

    const row =
      this.found(`[data-open="${CSS.escape(id)}"]`) ??
      [...this.host.renderRoot.querySelectorAll(".pane.list [data-open]")].find(
        (each): each is HTMLElement =>
          each instanceof HTMLElement &&
          each.getBoundingClientRect().top >= top,
      );

    // With no row here at all, such as a table's own, the host brings it
    if (row === undefined) this.focusOpen(id);
    else row.focus({ preventScroll: true });
  }

  /** A row is picked: its detail shows, with an entry of its own to go back through on a narrow screen. */
  pick(id: Id) {
    if (id === this.selected) return;

    const url = new URL(location.href);

    url.searchParams.set(this.options.param, id);

    if (this.narrow && this.selected === undefined)
      pushRow({ [fromList]: true }, url);
    else history.replaceState(history.state, "", url);

    this.show(id);
  }

  /** A link in the detail is followed to another row: an entry of its own, so Back returns to this one, and the chevron still leads to the list. */
  follow(id: Id) {
    if (id === this.selected) return;

    const url = new URL(location.href);

    url.searchParams.set(this.options.param, id);
    pushDetail({}, url);
    this.show(id);
  }

  /** The picked row goes by another id: the address and the entry follow, with nothing travelling. */
  rename(id: Id) {
    const url = new URL(location.href);

    url.searchParams.set(this.options.param, id);
    history.replaceState(history.state, "", url);
    this.selected = id;
    this.host.requestUpdate();
  }

  /** Back to the list: a step back through history when the list pushed the detail, else the list takes the entry's place. */
  back() {
    if (this.selected === undefined) return;

    if (pushedByList()) {
      history.back();

      return;
    }

    const url = new URL(location.href);

    url.searchParams.delete(this.options.param);
    history.replaceState(history.state, "", url);
    this.show(undefined);
  }

  focusOpen(id: string) {
    const selector = `[data-open="${CSS.escape(id)}"]`;
    const found = this.found(selector);

    if (found === undefined) {
      const { reveal } = this.options;

      if (reveal !== undefined) {
        reveal(id);
        void this.host.updateComplete.then(() =>
          requestAnimationFrame(() => {
            const drawn = this.found(selector);

            drawn?.focus();
            drawn?.scrollIntoView({ block: "nearest" });
          }),
        );
      }

      return;
    }

    found.focus();
    found.scrollIntoView({ block: "nearest" });
  }

  /** The id of the row an event came through, from the `data-open` element it passed. */
  static openOf(event: Event) {
    return event
      .composedPath()
      .find(
        (each): each is HTMLElement =>
          each instanceof HTMLElement && each.dataset["open"] !== undefined,
      )?.dataset["open"];
  }

  /** The arrow keys move the focus along the rows; Enter and Space are the button's own. */
  readonly onListKey = (event: KeyboardEvent) => {
    if (
      !isKey(event.key) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;

    const from = PickedRow.openOf(event);

    if (from === undefined) return;

    const { shown } = this.options;

    const to = stepped(
      shown === undefined
        ? this.stops
        : this.stops.filter((stop) => stop === from || shown(stop)),
      from,
      event.key,
    );

    event.preventDefault();

    if (to === undefined) return;

    this.cursor = to;
    this.focusOpen(to);
  };

  readonly onFocus = (event: FocusEvent) => {
    const id = PickedRow.openOf(event);

    if (id !== undefined && id !== this.cursor) {
      this.cursor = id;
      this.host.requestUpdate();
    }
  };

  /** The one row a Tab into the list lands on: where the keys last were, else the picked one, else the first. */
  tabbable() {
    return (
      this.stops.find((stop) => stop === this.cursor) ??
      this.stops.find((stop) => stop === this.selected) ??
      this.stops[0]
    );
  }

  /** The chevron at the start of the detail's title row, on a narrow screen. */
  backButton(label: string) {
    return this.narrow
      ? html`<gw-button
          class="back"
          size="small"
          appearance="plain"
          variant="neutral"
          labels="hide"
          label=${label}
          title=${label}
          icon=${phCaretLeft}
          data-back
          autofocus
          @click=${() => this.back()}
          >${label}</gw-button
        >`
      : nothing;
  }

  /** The list and the detail in their layout. */
  render(list: TemplateResult, detail: TemplateResult): TemplateResult {
    const gone = this.selected === undefined && (this.narrow || this.listAlone);

    return html`<gw-split-layout
      page=${this.selected === undefined ? "list" : "detail"}
      ?list-alone=${this.listAlone}
      list-width=${
        this.listFallbackRem === undefined
          ? nothing
          : `${this.listFallbackRem}rem`
      }
      storage-key=${this.options.widthKey}
      list-label=${this.options.listLabel}
      detail-label=${this.options.detailLabel}
      ?no-transition=${this.options.transition === false}
      @back=${this.onBack}
      @before-focus=${this.onBeforeFocus}
      @toggle=${this.leaving.onToggle}
    >
      <div
        slot="list"
        class="pane list"
        data-pane="list"
        @keydown=${this.onListKey}
        @focusin=${this.onFocus}
      >
        ${list}
      </div>
      <div slot="detail" class="pane detail" data-pane="detail">
        ${this.leaving.draw(gone, detail)}
      </div>
    </gw-split-layout>`;
  }
}

/** The look of the list and its detail, in Groundwork's tokens. */
export const pickedRowStyles = [
  splitLayoutStyles,
  css`
    :host {
      display: flex;
      flex: 1 1 auto;
      flex-direction: column;
      gap: var(--gw-space-3);
      box-sizing: border-box;
      min-height: 0;
      padding: 0;
      font-size: var(--gw-font-size-s);
      color: var(--gw-color-text-primary);
    }

    /* A bottom sheet has no height of its own to fill: the lists scroll in what it allows */
    :host([data-bottom]) {
      flex: none;
      block-size: var(
        --gw-sheet-body-height,
        calc(min(var(--gw-sheet-height, 85vh), 100dvh) - 3.5rem)
      );
    }

    h2,
    h3,
    p {
      margin: 0;
    }

    ul {
      margin: 0;
      padding: 0;
      list-style: none;
    }

    gw-split-layout,
    .pane {
      box-sizing: border-box;
    }

    /* The filter bar holds still over the rows, which scroll under it */
    .list {
      display: flex;
      flex-direction: column;
      block-size: 100%;
      overflow: hidden;
      container-type: inline-size;
    }

    .list > .scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow: hidden auto;
      overscroll-behavior: contain;
    }

    .bar {
      flex: none;
      display: flex;
      flex-wrap: wrap;
      gap: var(--gw-space-2);
      align-items: center;
      padding: var(--gw-space-2) var(--gw-space-3);
    }

    .bar > gw-input {
      flex: 1 1 100%;
      min-inline-size: 0;
    }

    .bar > gw-select {
      flex: 1 1 7rem;
      min-inline-size: 0;
    }

    .bar > .chips,
    .bar > .tally {
      display: flex;
      flex: 1 1 100%;
      flex-wrap: wrap;
      gap: var(--gw-space-2);
      align-items: center;
    }

    .bar > .tally {
      justify-content: space-between;
    }

    .detail {
      min-width: 0;
    }

    .group > .heading {
      position: sticky;
      inset-block-start: 0;
      z-index: 1;
      display: flex;
      gap: var(--gw-space-2);
      align-items: center;
      box-sizing: border-box;
      width: 100%;
      min-height: var(--gw-target-min, 2.25rem);
      padding: var(--gw-space-1) var(--gw-space-2);
      font: inherit;
      font-weight: var(--gw-font-weight-strong);
      color: var(--gw-color-text-secondary);
      text-align: start;
      cursor: pointer;
      background: var(--gw-color-surface-overlay);
      border: 0;
      border-block-end: var(--gw-border-width) solid
        var(--gw-color-border-quiet);
      --gw-icon-size: 1.25em;
    }

    .group > .heading:hover {
      color: var(--gw-color-text-primary);
      background: var(--gw-color-fill-neutral-hovered);
    }

    .group > .heading:focus-visible {
      outline: var(--gw-focus-width) solid var(--gw-color-focus);
      outline-offset: calc(-1 * var(--gw-focus-width));
    }

    .heading svg {
      flex: none;
      width: 1em;
      height: 1em;
      fill: var(--gw-color-accent);
    }

    .subheading {
      padding: var(--gw-space-1) var(--gw-space-3);
      font-size: var(--gw-font-size-xs);
      font-weight: var(--gw-font-weight-strong);
      color: var(--gw-color-text-secondary);
      background: var(--gw-color-surface-raised);
      border-block-end: var(--gw-border-width) solid
        var(--gw-color-border-quiet);
    }

    /* A row in a list: its columns are the host's own */
    .item {
      display: grid;
      column-gap: var(--gw-space-3);
      align-items: center;
      min-width: 0;
      padding: var(--gw-space-1) var(--gw-space-3);
      cursor: pointer;
      border-block-end: var(--gw-border-width) solid
        var(--gw-color-border-quiet);
    }

    .item:hover {
      background: var(--gw-color-fill-neutral-hovered);
    }

    .item[aria-current="true"] {
      background: var(--gw-color-fill-accent-quiet);
    }

    .item:has(.open:focus-visible) {
      outline: var(--gw-focus-width) solid var(--gw-color-focus);
      outline-offset: calc(-1 * var(--gw-focus-width));
    }

    /* The button that picks the row: the title, the whole row's press */
    .open {
      display: flex;
      gap: var(--gw-space-2);
      align-items: center;
      min-width: 0;
      min-height: var(--gw-target-min, 2.25rem);
      padding: 0;
      font: inherit;
      color: var(--gw-color-text-strong);
      text-align: start;
      cursor: pointer;
      background: none;
      border: 0;
    }

    .open > gw-chip,
    .open > .quiet {
      flex: none;
      white-space: nowrap;
    }

    .open:focus-visible {
      outline: none;
    }

    .title {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .quiet {
      min-width: 0;
      overflow: hidden;
      font-size: var(--gw-font-size-xs);
      color: var(--gw-color-text-secondary);
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .back {
      flex: none;
    }

    .page-title {
      display: flex;
      gap: var(--gw-space-2);
      align-items: center;
      padding-block: var(--gw-space-2);
    }

    .page-title h2 {
      flex: 1;
      min-width: 0;
      font-size: var(--gw-font-size-l);
      color: var(--gw-color-text-strong);
      overflow-wrap: anywhere;
    }

    .actions,
    .line {
      display: flex;
      flex-wrap: wrap;
      gap: var(--gw-space-2);
      align-items: center;
    }

    .details {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: var(--gw-space-3);
    }

    .details h3 {
      font-size: var(--gw-font-size-m);
      color: var(--gw-color-text-strong);
    }

    .details section {
      display: grid;
      gap: var(--gw-space-2);
      min-width: 0;
    }

    .details ul {
      display: grid;
      gap: var(--gw-space-1);
    }

    .empty {
      padding: var(--gw-space-8) var(--gw-space-4);
    }

    .mono {
      font-family: var(--gw-font-mono);
      overflow-wrap: anywhere;
    }

    pre {
      margin: 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
  `,
];
