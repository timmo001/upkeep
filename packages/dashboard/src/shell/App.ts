/**
 * The one page, `<upkeep-app>`: the header, one row across the whole window,
 * the stressed machine's strip under it (`<upkeep-machine-strip>`, only while
 * the right column isn't showing),
 * then the coordinators on the left, the chat in the middle, what needs him
 * on the right, and a sheet over them when one is open. It provides the
 * page's contexts
 * (including the open held items, followed once for everyone) and loads each
 * area as it's shown. Nothing here unmounts the chat.
 *
 * On a desktop the left and right columns are docked beside the chat. Each
 * collapses and expands from its header button or `[` and `]`, slides with
 * Groundwork's motion, and is resized by its `gw-resize-handle`, with its
 * width and whether it's open kept on this device. Where a column has no
 * room it becomes a `gw-sheet` from its own edge instead: the coordinators
 * from the start where Groundwork's sheet rule says so (a phone), and the
 * panel from the end a little before that, below the width where both docked
 * at their least would leave the chat under its room (55rem), its header
 * button staying at the far right and opening it. Crossing a width moves a
 * column between its dock and its sheet with `moveBefore`, so its areas stay
 * connected and keep their feeds, scroll and typed text; the chat never moves.
 * A browser without `moveBefore` (Safari) takes the column off the page and
 * puts it back, and its areas start again there.
 *
 * Every sheet over the page is a `gw-sheet`: scrim, chevron close, Escape,
 * focus kept inside, slide and fade. A sheet opened from another sheet (the
 * Review from Decisions) takes a history entry of its own, so Back, Forward
 * and dismissing it (Escape, the scrim, the chevron) move between the two
 * without a reload; one opened from the page, and leaving by any other route
 * (a coordinator picked, an item answered), write over the entry, so no
 * keypress adds one.
 *
 * An agent's chat is in the address too (`session`), and opening one adds a
 * history entry, so Back returns to the chat it was opened from and Forward
 * goes back to it.
 */
import { ContextProvider } from "@lit/context";
import { CoordinatorId, SessionId } from "@upkeep/api/ids";
import { sheetQuery, sidewaysQuery } from "@timmo001/groundwork-ui/adaptive.ts";
import { shortcutKey } from "@timmo001/groundwork-ui/keys.ts";
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import "@timmo001/groundwork-ui/define/gw-resize-handle.ts";
import "@timmo001/groundwork-ui/define/gw-sheet.ts";
import { GwResizeHandle } from "@timmo001/groundwork-ui/gw-resize-handle.ts";
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import { Option, Predicate, Schema } from "effect";
import { css, html, LitElement, nothing, render, unsafeCSS } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { html as staticHtml, unsafeStatic } from "lit/static-html.js";
import {
  type Bare,
  columnKeys,
  type Drawer,
  openContext,
  remoteContext,
  runningContext,
  Running,
  Waiting,
  waitingContext,
  type Selected,
  selectedContext,
  SelectLike,
  serverContext,
  serverUrl,
  sessionBarContext,
  sendingContext,
  sheetActionsContext,
  transportOf,
  type Target,
} from "./contexts.ts";
// The app's token is in the page's storage before this module runs: its
// top-level await holds this one back, as the shell reads the token once
import "../android-app.ts";
import "../machines/strip.ts";
import "./header.ts";
import "./reload.ts";
import type { Reload } from "./reload.ts";
import { Roster } from "../decisions/roster.ts";
import { Sending } from "../light/sending.ts";
import { emptyHeld, handoverContext, HeldFeed, heldContext } from "./held.ts";
import { reconnectingStyles } from "./reconnecting.ts";
import { emptyMoving, MovesFeed, movingContext } from "./moves.ts";
import { lastHome, HomeFeed, homeContext } from "./home.ts";
import { lastMarks, MarksFeed, marksContext } from "./marks.ts";
import { serverOf } from "./plain-http.ts";
import {
  entryChanged,
  entryHere,
  numberEntry,
  pushEntry,
  pushSheet,
  replaceEntry,
  spendJump,
} from "./entry.ts";
import { guardOf, holdsText } from "./guard.ts";
import {
  type Area,
  areaOf,
  areasIn,
  isSheet,
  type Place,
  sheet,
  type SheetId,
} from "./registry.ts";
import { type Remote, remote } from "./remote.ts";
import { storedToken, tokenKey } from "./token.ts";
import { syncWorkerSession } from "./worker-session.ts";

const element = (area: Area) =>
  staticHtml`<${unsafeStatic(area.tag)}></${unsafeStatic(area.tag)}>`;

const general = Schema.decodeSync(CoordinatorId)("general");

const coordinatorIn = (url: URL) =>
  Option.getOrElse(
    Schema.decodeUnknownOption(CoordinatorId)(
      url.searchParams.get("coordinator"),
    ),
    () => general,
  );

/** The agent's chat the address names, when it names one. */
const sessionIn = (url: URL) =>
  Option.getOrUndefined(
    Schema.decodeUnknownOption(SessionId)(url.searchParams.get("session")),
  );

/** A jump by id carries nothing. */
const targetOf = (to: Bare | Target): Target =>
  Predicate.isString(to) ? { area: to, params: {} } : to;

const sides: ReadonlyArray<Drawer> = ["left", "right"];

const drawerHeading: Record<Drawer, string> = {
  left: "Coordinators",
  right: "Needs you",
};

/**
 * Each docked column's least and starting width, in rem, and the room the
 * chat keeps beside them: the right gives way first, then the left.
 */
const limits = {
  left: { min: 12, fallback: 15 },
  right: { min: 16, fallback: 20 },
} as const;

const chatMinRem = 27;

/** The width below which docking both columns at their least would leave the chat under its room: the right becomes a drawer there. */
const dockedRem = chatMinRem + limits.left.min + limits.right.min;

/** How long a step through history has to land before it's taken to have had nowhere to go. */
const stepWait = 1000;

const storage = getStorage();

/** Chromium 133 and Firefox 144 have it; Safari doesn't yet. */
const movesNodes = "moveBefore" in Element.prototype;
const widthKey = (side: Drawer) => `upkeep.dock.${side}.width`;

const collapsedKey = (side: Drawer) => `upkeep.dock.${side}.collapsed`;

/** The width a handle set on this device, if it's a width. */
const decodeWidth = Schema.decodeUnknownOption(
  Schema.Finite.check(Schema.isGreaterThan(0)),
);

const storedWidth = (side: Drawer) =>
  Option.getOrUndefined(decodeWidth(storage.get(widthKey(side))));

const storedCollapsed = () =>
  sides.filter((side) => storage.get(collapsedKey(side)) === true);

const storedWidths = () => ({
  left: storedWidth("left"),
  right: storedWidth("right"),
});

const sheetIn = (url: URL) => {
  const asked = url.searchParams.get("sheet");

  return isSheet(asked) ? asked : undefined;
};

interface Fit {
  readonly width: number;
  readonly min: number;
  readonly max: number;
  readonly fallback: number;
}

export class App extends LitElement {
  static override readonly properties = {
    sheetId: { state: true },
    shownId: { state: true },
    drawer: { state: true },
    drawers: { state: true },
    depth: { state: true },
    collapsed: { state: true },
    widths: { state: true },
    bodyWidth: { state: true },
    moving: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: grid;
      grid-template-rows: auto auto minmax(0, 1fr) auto;
      height: 100dvh;
      overflow: hidden;
    }

    upkeep-header {
      box-sizing: border-box;
    }

    /* The open chat's controls, drawn here by the chat so the header is one
       row: the name for assistive technology only (the jump button shows
       where you are), then the buttons */
    [data-session-bar] {
      display: flex;
      align-items: center;
      gap: var(--upkeep-session-gap, var(--gw-space-1, 0.25rem));
      min-width: 0;
    }

    [data-session-bar] .name {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      margin: 0;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }

    [data-session-bar] > * {
      flex: none;
    }

    /* About as an item of the menu on a phone, and the header actions'
       confirmation, draw nothing but a popover: out of the flow, so they add no
       gap to the row */
    [data-session-bar] > gw-popover,
    [data-session-bar] upkeep-about[inmenu] {
      position: absolute;
    }

    [data-session-bar] [data-back] {
      flex: none;
    }

    [data-session-bar] .title {
      flex: 0 1 auto;
      /* Kept before the header folds anything, or it shrinks to about a letter */
      min-inline-size: 3rem;
      max-inline-size: 16rem;
      margin: 0;
      overflow: hidden;
      font-size: var(--gw-font-size-m, 1rem);
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* Where the title can't keep its least width even with everything folded,
       it stays for assistive technology only, and the session's menu names the
       session */
    @container (max-width: 21rem) {
      [data-session-bar] .title {
        position: absolute;
        inline-size: 1px;
        min-inline-size: 0;
        block-size: 1px;
        clip-path: inset(50%);
      }
    }

    /* The docked columns around the chat; a column that is a sheet at this
       width, or collapsed, has no track. The chat snaps to its room, as a
       resize should: a column coming back slides in from its edge instead. */
    .body {
      position: relative;
      display: grid;
      grid-template-columns: var(--columns);
      min-height: 0;
    }

    .place {
      position: relative;
      min-width: 0;
      min-height: 0;
      overflow: auto;
    }

    .column {
      display: flex;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
      transition: visibility var(--gw-motion-slow);
    }

    /* Hidden once its track has closed, so it leaves the tab order and the
       reading order without snapping out first */
    .column[data-collapsed] {
      visibility: hidden;
    }

    /* The column keeps its width and hangs on the edge that moves, so it
       slides away with the track instead of being squeezed */
    .column.left {
      grid-column: 1;
      justify-content: flex-end;
    }

    .body > .place {
      grid-column: 2;
    }

    .column.right {
      grid-column: 3;
      justify-content: flex-start;
    }

    .column > .place {
      flex: none;
      box-sizing: border-box;
      inline-size: var(--width);
      block-size: 100%;
      background: var(
        --gw-color-surface-lower,
        var(--gw-color-surface-default)
      );
    }

    /* Collapsing or expanding glides the chat to its new room; a resize or a
       handle's drag follows at once */
    .body[data-moving] {
      transition: grid-template-columns var(--gw-motion-slow)
        var(--gw-motion-easing);
    }

    .column.left > .place {
      border-inline-end: var(--gw-border-width) solid
        var(--gw-color-border-quiet);
    }

    .column.right > .place {
      border-inline-start: var(--gw-border-width) solid
        var(--gw-color-border-quiet);
    }

    /* Each handle sits on its column's border with the chat */
    gw-resize-handle {
      position: absolute;
      inset-block: 0;
      z-index: 2;
    }

    gw-resize-handle.left {
      inset-inline-start: calc(
        var(--left-column) - var(--gw-resize-handle-size, 1.5rem) / 2
      );
    }

    gw-resize-handle.right {
      inset-inline-end: calc(
        var(--right-column) - var(--gw-resize-handle-size, 1.5rem) / 2
      );
    }

    /* While a handle is dragged the resize cursor holds over the page and
       nothing it passes over gets selected */
    .body:has(gw-resize-handle[dragging]) {
      cursor: col-resize;
      user-select: none;
    }

    /* A column in its drawer fills it and scrolls there */
    gw-sheet .place {
      flex: 1;
    }

    gw-sheet[data-drawer="right"] {
      --gw-sheet-width: 24rem;
    }

    /* The left drawer is the docked column's surface, so the sheets pinned at
       its foot match the rows they cover as they scroll under */
    gw-sheet[data-drawer="left"] {
      --gw-sheet-background: var(
        --gw-color-surface-lower,
        var(--gw-color-surface-default)
      );
    }

    /* A sheet holds cards and forms: wider than the 20rem default, and no wider than the screen */
    gw-sheet[data-name="sheet"] {
      --gw-sheet-width: 32rem;
    }

    /* Its back is set only so Android's Back steps out of a detail, which has a chevron of its own: the header stays as it is */
    gw-sheet[data-name="sheet"]::part(back) {
      display: none;
    }

    gw-sheet[data-name="sheet"]::part(close) {
      order: -1;
    }

    /* A sheet that is more than a list (wide in the registry) takes about three quarters of the window up to a cap,
       still over the page and from its own edge. It is never narrower than the 60rem a list and its detail need side
       by side (the width the panes turn into pages below), so a window narrower than that gets it whole. The one place
       the width is set, so every wide sheet sits the same; its panes run to the sheet's edges, and the outer inset is
       set here too */
    /* The Reload bar is pinned over the window's bottom, where a phone's sheet asks */
    gw-sheet[data-name="sheet"]::part(discard) {
      padding-block-end: calc(
        var(--gw-space-4) + var(--upkeep-reload-size, 0px)
      );
    }

    gw-sheet[data-wide] {
      --gw-sheet-width: clamp(min(100vw, 60rem), 75vw, 100rem);
    }

    gw-sheet[data-wide]::part(body) {
      padding: 0;
    }

    /* An area still loading stands in at full height, so a bottom sheet opens
       at its opening size: one sized from the sheet's height would otherwise
       arrive at none, and never grow */
    @media ${unsafeCSS(sheetQuery())} {
      gw-sheet[data-name="sheet"] > :not(:defined) {
        min-block-size: 100dvh;
      }
    }

    /* Just ask is a chat of its own: a column that scrolls its own thread */
    gw-sheet[data-sheet="just-ask"] {
      --gw-sheet-width: 30rem;
      --gw-sheet-height: 92dvh;
      --gw-adaptive-sheet-open-height: 92dvh;
    }

    gw-sheet[data-sheet="just-ask"]::part(body) {
      gap: 0;
      padding: 0;
      overflow: hidden;
    }

    [data-sheet-actions] {
      display: flex;
      align-items: center;
      gap: var(--gw-space-2);
    }

    [data-sheet-actions]:empty {
      display: none;
    }

    /* When the Issues and PRs list was collected, left out where the sheet is at the bottom */
    [data-sheet-actions] [data-collected] {
      font-size: var(--gw-font-size-xs);
      color: var(--gw-color-text-secondary);
      white-space: nowrap;
    }

    @media ${unsafeCSS(sheetQuery())} {
      [data-sheet-actions] [data-collected] {
        display: none;
      }
    }

    ${reconnectingStyles}
  `;

  declare private sheetId: SheetId | undefined;
  /** The sheet whose content is drawn: `sheetId`, kept a moment after it closes so the sheet slides away full. */
  declare private shownId: SheetId | undefined;
  declare private drawer: Drawer | undefined;
  /** The columns that are drawers at this width. */
  declare private drawers: ReadonlyArray<Drawer>;
  /** How far the current entry is into its sheet, such as at a list's detail. */
  declare private depth: number;
  /** The docked columns collapsed on this device. */
  declare private collapsed: ReadonlyArray<Drawer>;
  /** The widths the handles set on this device; none while a column is at its default. */
  declare private widths: {
    readonly left?: number | undefined;
    readonly right?: number | undefined;
  };
  /** The body's width, so each column keeps the chat its room. */
  declare private bodyWidth: number;
  /** Whether a column is collapsing or expanding, so the tracks glide. */
  declare private moving: boolean;
  private settling: ReturnType<typeof setTimeout> | undefined;

  private rem = 16;
  private resetting: Drawer | undefined;

  private target: Target | undefined;
  private coordinator: CoordinatorId;
  private session: SessionId | undefined;
  private leaving: ReturnType<typeof setTimeout> | undefined;

  /** The runtime every area calls the server through, while the page is on screen. */
  private remote: Remote | undefined;
  private readonly server: string;
  private readonly connectTo: () => Remote | undefined;
  private readonly remoteProvider: ContextProvider<typeof remoteContext>;
  private readonly heldProvider: ContextProvider<typeof heldContext>;
  private readonly heldFeed: HeldFeed;
  private readonly movingProvider: ContextProvider<typeof movingContext>;
  private readonly movesFeed: MovesFeed;
  private readonly homeFeed: HomeFeed;
  private readonly marksFeed: MarksFeed;
  private readonly handoverProvider: ContextProvider<typeof handoverContext>;
  private readonly sessionBarProvider: ContextProvider<
    typeof sessionBarContext
  >;
  private readonly sheetActionsProvider: ContextProvider<
    typeof sheetActionsContext
  >;
  /** The unread handovers, for the count the header shows. */
  private readonly roster = new Roster(this);

  private readonly columns = {
    left: window.matchMedia(sheetQuery()),
    right: window.matchMedia(`${sheetQuery()}, (width < ${dockedRem}rem)`),
  };

  /** A phone on its side, where half a screen shows next to nothing. */
  private readonly sideways = window.matchMedia(sidewaysQuery);

  private readonly onTurn = () => this.requestUpdate();

  private readonly size = new ResizeObserver((entries) => {
    const entry = entries.at(-1);

    if (entry === undefined) return;

    this.bodyWidth = entry.contentRect.width;
    this.rem =
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize) ||
      16;
  });

  private readonly openProvider = new ContextProvider(this, {
    context: openContext,
  });

  private readonly selectedProvider = new ContextProvider(this, {
    context: selectedContext,
  });

  constructor() {
    super();

    const url = new URL(location.href);

    this.sheetId = sheetIn(url);
    this.shownId = this.sheetId;
    this.drawer = undefined;
    this.drawers = this.drawersNow();
    this.depth = 0;
    this.collapsed = storedCollapsed();
    this.widths = storedWidths();
    this.bodyWidth = window.innerWidth;
    this.moving = false;
    this.coordinator = coordinatorIn(url);
    this.session = sessionIn(url);

    const server = serverUrl(location);
    const token = storedToken(localStorage.getItem(tokenKey));

    this.server = server;
    this.connectTo = () =>
      token === undefined
        ? undefined
        : remote(server, token, transportOf(location));
    this.remote = this.connectTo();

    new ContextProvider(this, {
      context: serverContext,
      initialValue: server,
    });
    this.remoteProvider = new ContextProvider(this, {
      context: remoteContext,
      initialValue: this.remote,
    });
    this.heldProvider = new ContextProvider(this, {
      context: heldContext,
      initialValue: emptyHeld,
    });
    this.heldFeed = new HeldFeed((state) => this.heldProvider.setValue(state));
    this.movingProvider = new ContextProvider(this, {
      context: movingContext,
      initialValue: emptyMoving,
    });
    this.movesFeed = new MovesFeed((state) =>
      this.movingProvider.setValue(state),
    );

    const homeProvider = new ContextProvider(this, {
      context: homeContext,
      initialValue: lastHome(),
    });

    this.homeFeed = new HomeFeed((home) => homeProvider.setValue(home));

    const marksProvider = new ContextProvider(this, {
      context: marksContext,
      initialValue: lastMarks(),
    });

    this.marksFeed = new MarksFeed((marks) => marksProvider.setValue(marks));

    this.handoverProvider = new ContextProvider(this, {
      context: handoverContext,
      initialValue: 0,
    });
    this.sessionBarProvider = new ContextProvider(this, {
      context: sessionBarContext,
      initialValue: undefined,
    });
    this.sheetActionsProvider = new ContextProvider(this, {
      context: sheetActionsContext,
      initialValue: undefined,
    });
    new ContextProvider(this, {
      context: sendingContext,
      initialValue: new Sending(),
    });

    const running = new ContextProvider(this, {
      context: runningContext,
      initialValue: 0,
    });

    this.addEventListener("upkeep-running", (event) => {
      if (event instanceof Running) running.setValue(event.count);
    });

    const waiting = new ContextProvider(this, {
      context: waitingContext,
      initialValue: 0,
    });

    this.addEventListener("upkeep-waiting", (event) => {
      if (event instanceof Waiting) waiting.setValue(event.count);
    });
    this.addEventListener("upkeep-select-like", (event) => {
      if (!(event instanceof SelectLike)) return;

      // The column that holds the selection comes into view, then hears of it from the document
      event.stopPropagation();
      this.go("sessions");
      void customElements
        .whenDefined("upkeep-sessions")
        .then(() => this.updateComplete)
        .then(() => document.dispatchEvent(new SelectLike(event.session)));
    });
    this.provideOpen();
    this.provideSelected();
  }

  private drawersNow() {
    return sides.filter((side) => this.columns[side].matches);
  }

  private readonly onColumns = () => {
    this.drawers = this.drawersNow();

    // A drawer whose column came back has nothing to show
    if (this.drawer !== undefined && !this.drawers.includes(this.drawer))
      this.drawer = undefined;

    this.provideOpen();
  };

  /** Another tab changed the stored token, or cleared storage: the worker's copy follows it. */
  private readonly onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== tokenKey) return;

    void syncWorkerSession(
      this.server,
      storedToken(localStorage.getItem(tokenKey)),
    );
  };

  override connectedCallback() {
    super.connectedCallback();

    for (const side of sides)
      this.columns[side].addEventListener("change", this.onColumns);

    this.sideways.addEventListener("change", this.onTurn);
    document.addEventListener("keydown", this.onKey);
    window.addEventListener("popstate", this.onPop);
    window.addEventListener(entryChanged, this.onEntry);
    document.addEventListener("click", this.onOwnMove, true);
    document.addEventListener("keydown", this.onOwnMove, true);
    numberEntry();
    // A reload keeps the entry's place
    this.onEntry();

    window.addEventListener("storage", this.onStorage);

    // Put back on the page after being taken off it
    if (this.body.value !== undefined) this.size.observe(this.body.value);

    // A fresh runtime after being taken off the page, since the
    // last one was disposed with its socket
    if (this.remote === undefined) {
      this.remote = this.connectTo();
      this.remoteProvider.setValue(this.remote);
    }

    for (const place of ["left", "main", "right"] as const) {
      for (const area of areasIn(place)) void area.load();
    }

    this.heldFeed.start(this.remote);
    this.movesFeed.start(this.remote);
    this.homeFeed.start(this.remote);
    this.marksFeed.start(this.remote, serverOf(this.server));

    if (this.remote !== undefined) this.roster.start(this.remote);

    void sheet(this.sheetId)?.load();
  }

  override willUpdate() {
    this.handoverProvider.setValue(this.roster.handovers.length);
    this.park();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();

    for (const side of sides)
      this.columns[side].removeEventListener("change", this.onColumns);

    this.sideways.removeEventListener("change", this.onTurn);
    document.removeEventListener("keydown", this.onKey);
    window.removeEventListener("popstate", this.onPop);
    window.removeEventListener("storage", this.onStorage);
    window.removeEventListener(entryChanged, this.onEntry);
    document.removeEventListener("click", this.onOwnMove, true);
    document.removeEventListener("keydown", this.onOwnMove, true);

    this.landing = undefined;
    clearTimeout(this.stranded);
    this.size.disconnect();
    clearTimeout(this.leaving);
    clearTimeout(this.settling);
    this.heldFeed.stop();
    this.movesFeed.stop();
    this.homeFeed.stop();
    this.marksFeed.stop();

    // The runtime holds the socket and its reconnecting fibers
    void this.remote?.dispose();
    this.remote = undefined;
  }

  private readonly go = (to: Bare | Target) => {
    if (this.waiting(() => this.go(to))) return;

    const target = targetOf(to);
    const found = areaOf(target.area);

    if (found === undefined) return;

    // Activity's tabs are areas of its sheet, and a row in the open sheet leaves it where it is
    const into = isSheet(target.area)
      ? target.area
      : found.place === "activity"
        ? "activity"
        : undefined;

    if (into !== this.sheetId && this.asking(() => this.go(to))) return;

    this.target = target;

    // A link to a row, such as a commit, opens the sheet at it
    const jump = Object.keys(target.params ?? {}).length > 0;

    if (isSheet(target.area)) {
      this.setSheet(target.area, "from-sheet", jump);
      void found.load();
    } else if (found.place === "activity") {
      // Runs and checks and the Log are tabs of the Activity sheet
      this.setSheet("activity", "from-sheet", jump);
      void sheet("activity")?.load();
    } else {
      this.closeSheets(() => {
        const side =
          found.place === "left" || found.place === "right"
            ? found.place
            : undefined;

        // A docked column a jump lands in opens; one that's a sheet opens as its drawer
        if (side !== undefined && this.docked(side))
          this.setCollapsed(side, false);

        this.drawer =
          side !== undefined && this.drawers.includes(side) ? side : undefined;
        void this.updateComplete.then(() => this.reveal(found));
      });
    }

    this.provideOpen();
  };

  private readonly close = () => {
    if (this.waiting(this.close) || this.asking(this.close)) return;

    this.target = undefined;

    // A fix reviewed from the Pull requests sheet returns to it, at the same pull request
    if (this.under() === "pull-requests") {
      this.leaveSheet();

      return;
    }

    this.closeSheets(() => {
      this.drawer = undefined;
    });
    this.provideOpen();
  };

  /** The person is closing the sheet: whether it asks goes by what its area holds now. */
  private readonly beforeSheetCloses = (event: Event) => {
    const sheet = this.sheets.get("sheet");

    if (event.target !== event.currentTarget || sheet === undefined) return;

    // A step kept for an earlier question was not let go, so it stays untaken
    this.keptStep = undefined;

    const area = sheet.firstElementChild;
    const guard = guardOf(area);

    // Settings asks its own question, and the sheet stays until it's answered
    if (guard?.unsaved === true) {
      event.preventDefault();
      guard.leave(() => this.closeSheet());

      return;
    }

    sheet.dirty = holdsText(area);
  };

  /** Escape, the scrim or the chevron closed the sheet: only it goes, and a drawer under it stays. */
  private readonly sheetClosed = (event: Event) => {
    if (event.target !== event.currentTarget || this.sheetId === undefined)
      return;

    // Discarded on the way somewhere: on to there
    const step = this.keptStep;

    this.keptStep = undefined;

    if (step === undefined) this.closeSheet();
    else step();
  };

  /** Where the person was heading when the sheet asked about its unsent text. */
  private keptStep: (() => void) | undefined;

  /**
   * Whether `then` would lose what the open sheet holds. If so its question is
   * asked, or Settings' own, and `then` runs only once that's discarded.
   */
  private asking(then: () => void) {
    const sheet = this.sheets.get("sheet");
    const area = sheet?.firstElementChild;
    const guard = guardOf(area);

    if (guard?.unsaved === true) {
      setTimeout(() => guard.leave(then));

      return true;
    }

    if (sheet?.open !== true || !holdsText(area)) return false;

    // Once the command menu this may come from has closed and handed focus back, so the question has it
    setTimeout(() => {
      if (!sheet.open) return;

      // Asks, or goes back to editing while it's already asking. Kept after, as asking forgets the step kept before
      sheet.toggle();
      this.keptStep = then;
    });

    return true;
  }

  private readonly leaveThen = (move: () => void) => {
    const again = () => this.leaveThen(move);

    if (!this.waiting(again) && !this.asking(again)) move();
  };

  private closeSheet() {
    if (this.waiting(() => this.closeSheet())) return;

    this.target = undefined;

    this.leaveSheet();
    this.provideOpen();
  }

  /** Back and Forward: the address says which chat and which sheet are open, and the history entry already is. */
  private readonly onPop = (event: PopStateEvent) => {
    const before = this.at;

    this.onEntry();

    // Our own step through history: what was waiting on it runs now
    if (this.landing !== undefined) {
      this.land(true);

      return;
    }

    if (this.holds(event, before)) return;

    this.follow();
  };

  /** Puts the chat and the sheet the address names on show. */
  private follow() {
    const url = new URL(location.href);
    const coordinator = coordinatorIn(url);
    const session = sessionIn(url);

    if (coordinator !== this.coordinator || session !== this.session) {
      this.coordinator = coordinator;
      this.session = session;
      this.provideSelected();
    }

    this.takeSheet(sheetIn(url));
  }

  private takeSheet(id: SheetId | undefined) {
    if (id !== this.sheetId) {
      this.target = undefined;
      this.showSheet(id);

      if (id !== undefined) void sheet(id)?.load();
    }

    // What a sheet reads from the address (the Review's item) is read again
    this.provideOpen();
  }

  /** The number of the entry on show, to tell which way a move through history went and how far. */
  private at: number | undefined;

  private readonly onEntry = () => {
    const { number, depth } = entryHere();

    this.at = number;
    this.depth = depth;
  };

  /** A press or a key is the user's own: a row picked after it isn't the one the sheet was opened at. */
  private readonly onOwnMove = () => {
    spendJump();
  };

  /** Android's Back asks the open sheet first, which steps back through history like the browser's while it's into a detail. */
  private readonly sheetBack = (event: Event) => {
    if (event.target === event.currentTarget) history.back();
  };

  /** Unsaved edits or unsent text hold their sheet against Back: the step is undone, then taken again once they're let go. */
  private holds(event: PopStateEvent, before: number | undefined) {
    const sheet = this.sheets.get("sheet");
    const area = sheet?.firstElementChild;
    const url = new URL(location.href);

    if (
      this.sheetId === undefined ||
      sheetIn(url) === this.sheetId ||
      (guardOf(area)?.unsaved !== true &&
        !(sheet?.open === true && holdsText(area)))
    )
      return false;

    // Runs `leave` at once if there's nothing left to ask about, such as text sent meanwhile
    const askThen = (leave: () => void) => {
      if (!this.asking(leave)) leave();
    };

    // Only a followed address sends its own event, and it goes one forward
    const taken = !event.isTrusted
      ? 1
      : before === undefined || this.at === undefined
        ? 0
        : this.at - before;

    // Nothing else is to read the address it won't stay at
    event.stopImmediatePropagation();

    if (taken !== 0 && Math.abs(taken) < history.length) {
      this.step(-taken, (landed) =>
        askThen(() =>
          landed ? this.step(taken, () => this.follow()) : this.follow(),
        ),
      );
    } else {
      // No telling which way it came: the sheet takes an entry over this one, and leaving goes back to it
      url.searchParams.set("sheet", this.sheetId);
      pushSheet("page", url);
      askThen(() => this.step(-1, () => this.follow()));
    }

    return true;
  }

  /** What follows the step through history under way, if one is: `history.go` lands later. */
  private landing: Array<(landed: boolean) => void> | undefined;

  private stranded: ReturnType<typeof setTimeout> | undefined;

  /** `then` runs once the step lands, or is told it never did: with nowhere to go, `history.go` says nothing. */
  private step(by: number, then: (landed: boolean) => void) {
    this.landing = [then];
    this.stranded = setTimeout(() => {
      // The entry claims more behind it than there is, so it stops claiming any
      replaceEntry(new URL(location.href));
      this.land(false);
    }, stepWait);
    history.go(by);
  }

  private land(landed: boolean) {
    const landing = this.landing ?? [];

    clearTimeout(this.stranded);
    this.landing = undefined;

    for (const then of landing) then(landed);
  }

  /** Keeps `then` for after the step under way, when there is one. */
  private waiting(then: () => void) {
    this.landing?.push(then);

    return this.landing !== undefined;
  }

  /** The entry landed on may name the chat from before the sheet opened: it takes the one on show, as picking it would. */
  private carryChat() {
    const url = new URL(location.href);
    const session = sessionIn(url);

    if (coordinatorIn(url) === this.coordinator && session === this.session)
      return;

    if (this.coordinator === undefined) url.searchParams.delete("coordinator");
    else url.searchParams.set("coordinator", this.coordinator);

    if (this.session === undefined) url.searchParams.delete("session");
    else url.searchParams.set("session", this.session);

    if (
      entryHere().height > 0 ||
      (session === undefined && this.session === undefined)
    )
      history.replaceState(history.state, "", url);
    else pushEntry(url);
  }

  private drawerClosed(side: Drawer) {
    return (event: Event) => {
      if (event.target !== event.currentTarget || this.drawer !== side) return;

      this.drawer = undefined;
      this.provideOpen();
    };
  }

  /** The sheet this one was opened from, which closing it returns to. */
  private under() {
    if (this.sheetId === undefined) return undefined;

    const { from } = entryHere();

    return from !== undefined && isSheet(from) ? from : undefined;
  }

  /** Escape, the scrim or the chevron closes the sheet: one opened from another returns to it, one opened from the page leaves the page's entry. */
  private leaveSheet() {
    const under = this.under();

    if (under === undefined) {
      this.closeSheets();

      return;
    }

    this.step(-(entryHere().depth + 1), (landed) => {
      this.carryChat();

      const url = new URL(location.href);

      // With no step to it, the sheet under takes this entry
      if (!landed) {
        url.searchParams.set("sheet", under);
        history.replaceState(history.state, "", url);
      }

      this.takeSheet(sheetIn(url));
    });
  }

  /**
   * Closes the sheet and any under it, going back over the entries they added,
   * so none is left for Back; a sheet the page loaded with is only taken out of
   * the address. `then` runs once that's done.
   */
  private closeSheets(then: () => void = () => {}) {
    const height = this.sheetId === undefined ? 0 : entryHere().height;

    if (height === 0) {
      this.setSheet(undefined);
      then();

      return;
    }

    this.showSheet(undefined);
    this.step(-height, () => {
      this.carryChat();

      if (sheetIn(new URL(location.href)) !== undefined)
        this.setSheet(undefined);

      then();
      this.provideOpen();
    });
  }

  /**
   * Puts the sheet in the address. One opened from the page or from another
   * sheet takes a history entry of its own, so Back closes it; going from one
   * sheet to another any other way keeps to the entry there is.
   */
  private setSheet(
    id: SheetId | undefined,
    how?: "from-sheet",
    jump?: boolean,
  ) {
    const url = new URL(location.href);

    if (id === undefined) url.searchParams.delete("sheet");
    else url.searchParams.set("sheet", id);

    // A repository or time filter belongs to the sheet that set it
    if (id === undefined || id !== this.sheetId) {
      url.searchParams.delete("repo");
      url.searchParams.delete("since");
    }

    const from =
      this.sheetId === undefined
        ? "page"
        : how === "from-sheet" && id !== this.sheetId
          ? this.sheetId
          : undefined;

    if (id === undefined) replaceEntry(url);
    else if (from === undefined) history.replaceState(history.state, "", url);
    else
      pushSheet(
        from,
        url,
        jump,
        // Opened over the chat itself, not from a link to something in it
        from === "page" && jump !== true ? this.coordinator : undefined,
      );

    this.showSheet(id);
  }

  private showSheet(id: SheetId | undefined) {
    this.sheetId = id;
    clearTimeout(this.leaving);

    if (id !== undefined) {
      this.shownId = id;

      return;
    }

    // Its content stays while the sheet slides away, as long as the motion takes
    const ms = Number.parseFloat(
      getComputedStyle(this).getPropertyValue("--gw-motion-normal"),
    );

    this.leaving = setTimeout(
      () => {
        this.shownId = undefined;
      },
      (Number.isFinite(ms) ? ms : 250) + 50,
    );
  }

  /** Scrolls an area into view inside its own column, never the page. */
  private reveal(area: Area) {
    const shown = this.renderRoot.querySelector(area.tag);

    if (!(shown instanceof HTMLElement)) return;

    const column = shown.parentElement;

    if (column !== null) column.scrollTop = shown.offsetTop;
  }

  private provideOpen() {
    this.openProvider.setValue({
      sheet: this.sheetId,
      drawer: this.drawer,
      drawers: this.drawers,
      collapsed: this.collapsed,
      toggle: this.toggle,
      target: this.target,
      open: this.go,
      close: this.close,
      leaveThen: this.leaveThen,
    });
  }

  private setCollapsed(side: Drawer, collapsed: boolean) {
    if (this.collapsed.includes(side) === collapsed) return;

    // The tracks glide to their new widths for this one change, not for a resize or a handle's drag, which follow at once
    this.moving = true;
    clearTimeout(this.settling);
    this.settling = setTimeout(() => {
      this.moving = false;
    }, 450);

    this.collapsed = collapsed
      ? [...this.collapsed, side]
      : this.collapsed.filter((each) => each !== side);
    storage.set(collapsedKey(side), collapsed ? true : undefined);
  }

  /** A docked side collapses or expands; a sheet side opens or closes, one at a time. */
  private readonly toggle = (side: Drawer) => {
    if (this.waiting(() => this.toggle(side))) return;

    if (this.docked(side)) {
      this.setCollapsed(side, !this.collapsed.includes(side));
    } else if (this.sheetId === undefined && this.drawer === side) {
      this.drawer = undefined;
    } else {
      if (this.asking(() => this.toggle(side))) return;

      this.closeSheets(() => {
        this.drawer = side;
      });
    }

    this.provideOpen();
  };

  /** `[` and `]` collapse and expand the columns, where no field or overlay has the key. */
  private readonly onKey = (event: KeyboardEvent) => {
    const key = shortcutKey(event);
    const side = sides.find((each) => columnKeys[each] === key);

    if (side === undefined) return;

    event.preventDefault();
    this.toggle(side);
  };

  private readonly select = (coordinator: CoordinatorId) => {
    const url = new URL(location.href);

    url.searchParams.set("coordinator", coordinator);
    url.searchParams.delete("session");

    // Leaving an agent's chat is a step Back returns from; picking from a coordinator's own chat writes over the entry.
    // Under a sheet it's written in place, and closing carries it to the page's entry
    if (this.session === undefined || entryHere().height > 0)
      history.replaceState(history.state, "", url);
    else pushEntry(url);

    this.coordinator = coordinator;
    this.session = undefined;
    this.leaveLeftDrawer();
    this.provideSelected();
  };

  private readonly selectSession = (
    session: SessionId | undefined,
    coordinator = this.coordinator,
  ) => {
    if (session !== this.session) {
      const url = new URL(location.href);

      if (session === undefined) url.searchParams.delete("session");
      else url.searchParams.set("session", session);

      if (coordinator !== this.coordinator)
        url.searchParams.set("coordinator", coordinator);

      if (entryHere().height > 0) history.replaceState(history.state, "", url);
      else pushEntry(url);
    }

    this.coordinator = coordinator;
    this.session = session;
    this.leaveLeftDrawer();
    this.provideSelected();
  };

  /** Picking from the coordinators' drawer shows the chat it picked. */
  private leaveLeftDrawer() {
    if (this.drawer !== "left") return;

    this.drawer = undefined;
    this.provideOpen();
  }

  private provideSelected() {
    const value: Selected = {
      coordinator: this.coordinator,
      session: this.session,
      select: this.select,
      selectSession: this.selectSession,
    };

    this.selectedProvider.setValue(value);
  }

  /**
   * Each place's element, made once. The chat's stays where the template puts
   * it; a side's is moved by `settle` between its dock and its drawer, so the
   * template never owns it and never takes it off the page.
   */
  private readonly placed = new Map<Place, HTMLDivElement>();

  /** Where a column waits, in the page, while its dock or drawer is swapped for the other. */
  private readonly parking = createRef<HTMLDivElement>();

  /** Each side's scroll while it had a box to scroll in, put back when it gets one again. */
  private readonly scrolled = new Map<Place, number>();

  private place(place: Place) {
    const found = this.placed.get(place);
    const node = found ?? document.createElement("div");

    if (found === undefined) {
      node.className = "place";
      node.dataset["place"] = place;
      this.placed.set(place, node);

      if (place !== "main")
        node.addEventListener("scroll", () => {
          if (node.clientHeight > 0) this.scrolled.set(place, node.scrollTop);
        });
    }

    render(html`${areasIn(place).map(element)}`, node);

    return node;
  }

  private restoreScroll(side: Drawer) {
    const top = this.scrolled.get(side);
    const node = this.placed.get(side);

    if (top !== undefined && node !== undefined) node.scrollTop = top;
  }

  /** Where a side's column is now: its dock, or its drawer. */
  private home(side: Drawer) {
    const home = this.renderRoot.querySelector(
      this.docked(side) ? `.column.${side}` : `gw-sheet[data-name="${side}"]`,
    );

    return home instanceof HTMLElement ? home : null;
  }

  /**
   * Before a dock or a drawer is taken off the page, a column that is leaving
   * it waits in the parking element. Moving a node with `moveBefore` leaves
   * it connected, so its areas keep their feeds, their scroll and what was
   * typed (`connectedMoveCallback` on the elements that follow something does
   * nothing); taking it off the page and putting it back would close every
   * feed and open it again.
   */
  private park() {
    const parking = this.parking.value;

    if (parking === undefined || !movesNodes) return;

    for (const side of sides) {
      const node = this.placed.get(side);

      if (
        node?.isConnected !== true ||
        node.parentElement?.classList.contains("column") === this.docked(side)
      )
        continue;

      parking.moveBefore(node, null);
    }
  }

  /** Puts each side's column into its dock or its drawer, moving it if it's already on the page. */
  private settle() {
    for (const side of sides) {
      const home = this.home(side);
      const node = this.place(side);

      if (home === null || node.parentElement === home) continue;

      if (movesNodes && node.isConnected) home.moveBefore(node, null);
      else home.append(node);

      this.restoreScroll(side);
    }
  }

  /** The Groundwork sheets drawn, by name: the sheet over the page and each drawer. */
  private readonly sheets = new Map<string, GwSheet>();

  private readonly body = createRef<HTMLDivElement>();

  /** The header's slot for the open chat's controls, which the chat draws into. */
  private readonly sessionBar = createRef<HTMLDivElement>();

  /** The sheet header's slot for the open sheet's own controls, which it draws into. */
  private readonly sheetActions = createRef<HTMLDivElement>();

  private readonly reload = createRef<Reload>();

  private readonly leaveForReload = (reload: () => void) => {
    if (!this.asking(reload)) reload();
  };

  private keepSheet(name: string) {
    return (element: Element | undefined) => {
      if (element instanceof GwSheet) this.sheets.set(name, element);
      else this.sheets.delete(name);
    };
  }

  /** Opens and closes each Groundwork sheet to match what the page says is showing. */
  private syncSheets() {
    const wanted = new Map<string, boolean>([
      ["sheet", this.sheetId !== undefined],
      ["left", this.drawer === "left"],
      ["right", this.drawer === "right"],
    ]);

    for (const [name, open] of wanted) {
      const found = this.sheets.get(name);

      if (found === undefined) continue;

      if (open && !found.open) {
        found.show();

        // The Reload prompt, if it's showing, stays over the sheet that just opened
        this.reload.value?.raise();

        const side = sides.find((each) => each === name);

        if (side !== undefined) this.restoreScroll(side);
      }

      if (!open && found.open) found.close();
    }
  }

  override updated() {
    if (this.drawer === undefined) delete this.dataset["drawer"];
    else this.dataset["drawer"] = this.drawer;

    this.dataset["drawers"] = this.drawers.join(" ");
    this.dataset["collapsed"] = this.collapsed.join(" ");
    this.settle();
    this.syncSheets();
  }

  override firstUpdated() {
    if (this.body.value !== undefined) this.size.observe(this.body.value);

    // The chat draws its controls into the header once there is somewhere to draw them
    this.sessionBarProvider.setValue(this.sessionBar.value);
    this.sheetActionsProvider.setValue(this.sheetActions.value);
  }

  /** A column's width, and the range its handle moves in, with the chat kept its room. */
  private fit(): Record<Drawer, Fit> {
    const rem = this.rem;
    const room = this.bodyWidth - chatMinRem * rem;
    const least = (side: Drawer) => limits[side].min * rem;

    const taken = (side: Drawer) =>
      this.docked(side) && !this.collapsed.includes(side);

    const settle = (side: Drawer, beside: number): Fit => {
      const max = Math.max(least(side), room - beside);

      const clamp = (width: number) =>
        Math.round(Math.min(max, Math.max(least(side), width)));

      return {
        width: clamp(this.widths[side] ?? limits[side].fallback * rem),
        min: least(side),
        max,
        fallback: clamp(limits[side].fallback * rem),
      };
    };

    // The right gives way first, to the left's least, then the left to the right's width
    const first = settle("right", taken("left") ? least("left") : 0);
    const left = settle("left", taken("right") ? first.width : 0);
    const right = settle("right", taken("left") ? left.width : 0);

    return { left, right };
  }

  private docked(side: Drawer) {
    return !this.drawers.includes(side);
  }

  private handled(event: Event) {
    const handle = event.currentTarget;

    if (!(handle instanceof GwResizeHandle)) return undefined;

    const side = sides.find((each) => each === handle.dataset["side"]);

    return side === undefined ? undefined : { handle, side };
  }

  /** Draws a column at its handle's width as it's dragged. */
  private readonly onHandleInput = (event: Event) => {
    const from = this.handled(event);

    // Reset's glide lands on the default, which isn't kept as a set width
    if (from === undefined || this.resetting === from.side) return;

    this.widths = { ...this.widths, [from.side]: from.handle.value };
  };

  /** Keeps a column's new width on this device, or forgets it once reset. */
  private readonly onHandleChange = (event: Event) => {
    const from = this.handled(event);

    if (from === undefined) return;

    if (this.resetting === from.side) {
      this.resetting = undefined;
      this.widths = { ...this.widths, [from.side]: undefined };
      storage.set(widthKey(from.side), undefined);

      return;
    }

    this.widths = { ...this.widths, [from.side]: from.handle.value };
    storage.set(widthKey(from.side), from.handle.value);
  };

  /** A drag Esc put back keeps the width it had. */
  private readonly onHandleCancel = (event: Event) => {
    const from = this.handled(event);

    if (from !== undefined)
      this.widths = { ...this.widths, [from.side]: storedWidth(from.side) };
  };

  private readonly onHandleReset = (event: Event) => {
    const from = this.handled(event);

    if (from !== undefined) this.resetting = from.side;
  };

  private handle(side: Drawer, fit: Fit) {
    return html`<gw-resize-handle
      class=${side}
      data-side=${side}
      grow=${side === "left" ? "end" : "start"}
      label=${`Resize ${drawerHeading[side].toLowerCase()}`}
      min=${fit.min}
      max=${fit.max}
      default-value=${fit.fallback}
      .value=${fit.width}
      @input=${this.onHandleInput}
      @change=${this.onHandleChange}
      @cancel=${this.onHandleCancel}
      @reset=${this.onHandleReset}
    ></gw-resize-handle>`;
  }

  private column(side: Drawer, fit: Fit) {
    return html`<aside
      class="column ${side}"
      aria-label=${drawerHeading[side]}
      ?data-collapsed=${this.collapsed.includes(side)}
      style=${`--width: ${fit.width}px`}
    ></aside>`;
  }

  override render() {
    const shown = sheet(this.shownId);
    const fit = this.fit();
    const opened = (side: Drawer) => !this.collapsed.includes(side);

    const track = (side: Drawer) =>
      this.docked(side) && opened(side) ? `${fit[side].width}px` : "0px";

    // A side that is a sheet, or collapsed, has no track, so the chat takes its room
    const columns = [track("left"), "minmax(0, 1fr)", track("right")].join(" ");

    return html`
      <upkeep-header>
        <div slot="session" data-session-bar ${ref(this.sessionBar)}></div>
      </upkeep-header>
      <upkeep-machine-strip
        .columnShowing=${this.docked("right") && opened("right")}
      ></upkeep-machine-strip>
      <div
        class="body"
        ${ref(this.body)}
        ?data-moving=${this.moving}
        style=${`--columns: ${columns}; --left-column: ${track("left")}; --right-column: ${track("right")}`}
      >
        ${this.docked("left") ? this.column("left", fit.left) : nothing}
        ${this.place("main")}
        ${this.docked("right") ? this.column("right", fit.right) : nothing}
        ${
          this.docked("left") && opened("left")
            ? this.handle("left", fit.left)
            : nothing
        }
        ${
          this.docked("right") && opened("right")
            ? this.handle("right", fit.right)
            : nothing
        }
      </div>
      <upkeep-reload
        ${ref(this.reload)}
        .leave=${this.leaveForReload}
      ></upkeep-reload>
      ${sides.map((side) =>
        this.drawers.includes(side)
          ? html`<gw-sheet
              ${ref(this.keepSheet(side))}
              data-name=${side}
              data-drawer=${side}
              heading=${drawerHeading[side]}
              side=${side === "left" ? "start" : "end"}
              live
              @close=${this.drawerClosed(side)}
            ></gw-sheet>`
          : nothing,
      )}
      <gw-sheet
        ${ref(this.keepSheet("sheet"))}
        data-name="sheet"
        data-sheet=${shown?.id ?? ""}
        ?data-wide=${areaOf(shown?.id)?.wide === true}
        open-at=${
          this.sideways.matches || areaOf(shown?.id)?.tall === true
            ? "largest"
            : "half"
        }
        heading=${shown?.title ?? ""}
        wide-side="end"
        ?back=${this.depth > 0}
        ask-before-close
        @back=${this.sheetBack}
        @before-close=${this.beforeSheetCloses}
        @close=${this.sheetClosed}
        >${shown === undefined ? nothing : element(shown)}
        <div slot="actions" data-sheet-actions ${ref(this.sheetActions)}></div
      ></gw-sheet>
      <div class="parking" hidden ${ref(this.parking)}></div>
    `;
  }
}

customElements.define("upkeep-app", App);
