/**
 * The Decisions sheet, `<upkeep-decisions>`: everything waiting on the user,
 * the same things the Needs-you column lists, in a wide sheet (about three
 * quarters of the window up to a cap) still over the page. The list is on the left and the one picked is on the right, as its
 * card with the question, its choices, the recommendation, Answer, Send to
 * Inbox and Open. A narrow screen shows the list alone, and the one picked as
 * a page of its own with a chevron back to it (`Picked` keeps the history
 * entry, the keys and the focus).
 *
 * The list is under a filter bar: the kinds as chips with how many each would
 * show, one menu for the area (Personal, Work and All areas, opening on
 * `defaultScope`) and the coordinator, and a search. Under it the items
 * are grouped by kind in the server's own held order (urgent and permissions
 * first), a heading for each, one compact row per item. A row carries the one
 * press an item needs: a permission's own Allow and Deny buttons, else its
 * recommended choice, answering without opening the row. The held items come
 * from the page's one feed; the unread handovers beside them from the same
 * stream the rail uses. The arrow keys, j and k move through the rows, Enter
 * or a press picks one and puts the focus on its answer, and Esc closes the
 * page on a narrow screen, else the sheet. A wide screen opens on the first
 * item.
 *
 * Opening it for an item always shows that item: the filter is changed to one
 * that includes it, the item is picked, scrolled to, marked and focused. It
 * is in the address (`held`) while it is picked.
 *
 * Answering says so in a toast, never in the list: the answered row fades and
 * the ones after it close the gap, and the next one is picked, so a run of
 * answers never shoves anything down. Opening it puts the focus on the first
 * row (gw-sheet puts it on its close button, so it's moved on from there
 * once). In the search, Esc clears it, then the sheet closes.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-context-menu.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import { GwContextMenu } from "@timmo001/groundwork-ui/gw-context-menu.ts";
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import type { Segment } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import * as Infra from "@upkeep/api/infra/Service";
import * as HeldService from "@upkeep/api/held/Service";
import { answering } from "@upkeep/api/held/order";
import type { Held, InboxPayload } from "@upkeep/api/held/Schema";
import { type CoordinatorId, HeldId } from "@upkeep/api/ids";
import { defaultScope, type Scope } from "@upkeep/api/pull-requests";
import * as Runs from "@upkeep/api/runs/Service";
import { Clock, DateTime, Duration, Effect } from "effect";
import { css, html, nothing } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { repeat } from "lit/directives/repeat.js";
import {
  phCaretLeft,
  phDotsThreeVertical,
  phMagnifyingGlass,
} from "../icons.ts";
import { memoised } from "../live/support.ts";
import { Sheet, sheetStyles, valueOf, type Services } from "../search/sheet.ts";
import { Picked, within } from "../shell/picked.ts";
import { type OpenHeld, heldContext } from "../shell/held.ts";
import type { Remote } from "../shell/remote.ts";
import "@timmo001/groundwork-ui/define/gw-split-layout.ts";
import { splitLayoutStyles } from "../shell/split-pages.ts";
import { askerOf } from "../needs/groups.ts";
import { spans } from "../permission/details.ts";
import { type AnswerHost, HeldAnswers } from "./answers.ts";
import { type CardAnswer, commandOf, HeldCard, whoHasIt } from "./card.ts";
import "./card.ts";
import { type HeldAction, heldActions } from "./menu.ts";
import { rowAnswers } from "./actions.ts";
import { openMenu, owns, presses } from "./cards.ts";
import { leave } from "./leave.ts";
import { followLink } from "./links.ts";
import { Roster } from "./roster.ts";
import { placeOf } from "../shell/order.ts";
import { homeContext } from "../shell/home.ts";
import { withMark } from "../shell/mark-element.ts";
import { markFor, marksContext } from "../shell/marks.ts";
import {
  ageText,
  categories,
  chipOf,
  closedLine,
  coordinatorOf,
  countsOf,
  createdOf,
  type Entry,
  entriesOf,
  type EntryFilter,
  everything,
  groupsOf,
  heldOf,
  isPullCall,
  kindLabel,
  type Link,
  neighbour,
  quickChoiceOf,
  revealing,
  reviewOf,
  shownEntries,
  shortTitle,
  splitOf,
  titleOfEntry,
  marksUrgent,
} from "./view.ts";

const problems: Partial<Record<OpenHeld["connection"], string>> = {
  refused: "The server refused this page's token. Pair it again.",
  unreachable: "The server isn't answering. Trying again.",
};

/** A wait that can't spin: at least a minute, and never more than a timer can hold. */
const untilChange = (changesAtMs: number, nowMs: number) =>
  Duration.millis(Math.min(Math.max(changesAtMs - nowMs, 60_000), 2 ** 31 - 1));

const splitLabels: ReadonlyArray<{
  readonly id: Scope;
  readonly label: string;
}> = [
  { id: "personal", label: "Personal" },
  { id: "work", label: "Work" },
  { id: "all", label: "All areas" },
];

export class Decisions extends Sheet implements AnswerHost {
  static override readonly properties = {
    needing: { state: true },
    opensOn: { state: true },
    filter: { state: true },
    targeted: { state: true },
    focused: { state: true },
    closed: { state: true },
  };

  static override readonly styles = [
    sheetStyles,
    css`
      :host {
        display: flex;
        flex: 1 1 auto;
        flex-direction: column;
        min-height: 0;
        padding: 0;
      }

      /* A bottom sheet has no height of its own to fill: the lists scroll in what it allows */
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
        display: grid;
        flex: none;
        gap: var(--gw-space-2);
        padding: var(--gw-space-2) var(--gw-space-3);
        border-block-end: var(--gw-border-width) solid
          var(--gw-color-border-quiet);
      }

      .bar .row {
        display: flex;
        gap: var(--gw-space-2);
        align-items: center;
        min-width: 0;
      }

      .bar gw-segmented {
        flex: 1;
        min-width: 0;
      }

      .bar gw-input {
        flex: 1;
        min-width: 0;
      }

      /* The count the kind and area buttons already show, said to a screen reader as the list changes */
      .count {
        position: absolute;
        inline-size: 1px;
        block-size: 1px;
        overflow: hidden;
        clip-path: inset(50%);
        white-space: nowrap;
      }

      .items {
        flex: 1;
        min-height: 0;
        overflow: hidden auto;
        overscroll-behavior: contain;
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

      .item {
        position: relative;
        display: grid;
        /* A long answer or title wraps in the row rather than widening it */
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-1);
        min-height: var(--gw-target-min, 2.25rem);
        padding: var(--gw-space-2) var(--gw-space-3);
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

      .item[data-urgent] {
        box-shadow: inset 3px 0 0 var(--gw-color-border-danger);
      }

      .item:focus-visible,
      .empty:focus-visible {
        outline: var(--gw-focus-width) solid var(--gw-color-focus);
        outline-offset: calc(-1 * var(--gw-focus-width));
      }

      /* The item asked for, marked for a moment */
      .item[data-target] {
        animation: target var(--gw-motion-slow, 350ms) ease-out 2 alternate;
      }

      @keyframes target {
        from {
          background: var(--gw-color-fill-accent-quiet);
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .item[data-target] {
          animation: none;
        }
      }

      .meta {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1) var(--gw-space-2);
        align-items: center;
        min-width: 0;
        padding-inline-end: var(--gw-space-8, 2rem);
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-xs);
      }

      /* The row's ⋮: shown on hover, focus and the picked row, always on touch */
      .item > .more {
        position: absolute;
        inset-block-start: var(--gw-space-1);
        inset-inline-end: var(--gw-space-1);
      }

      @media (hover: hover) {
        .item:not(
            :hover,
            :focus-within,
            [aria-current="true"],
            [data-menu-open]
          )
          > .more {
          opacity: 0;
        }
      }

      @media (any-pointer: coarse) {
        .item > .more {
          opacity: 1;
        }
      }

      /* The scrim takes the hover while a row's menu is open */
      .item[data-menu-open]:not([aria-current="true"]) {
        background: var(--gw-color-fill-neutral-hovered);
      }

      .title {
        display: -webkit-box;
        overflow: hidden;
        color: var(--gw-color-text-strong);
        line-height: 1.35;
        overflow-wrap: anywhere;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
      }

      .command {
        overflow: hidden;
        color: var(--gw-color-text-secondary);
        font-family: var(--gw-font-mono, monospace);
        font-size: var(--gw-font-size-xs);
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .command.sentence {
        display: -webkit-box;
        font-family: inherit;
        overflow-wrap: anywhere;
        white-space: normal;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
      }

      .command code {
        font-family: var(--gw-font-mono, monospace);
      }

      .refused {
        grid-column: 1 / -1;
        margin: 0;
        font-size: var(--gw-font-size-s);
        color: var(--gw-color-danger);
        overflow-wrap: anywhere;
      }

      .quick {
        cursor: default;
      }

      .quick .which {
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-xs);
      }

      .quick gw-button {
        min-width: 0;
        max-width: 100%;
      }

      /* A short answer keeps its own width, where a wrapping button fills the row */
      .quick gw-button[wrap] {
        inline-size: auto;
      }

      /* Half of one line's height: a short answer stays a pill, and several lines aren't cut into */
      .quick gw-button[wrap]::part(button) {
        border-radius: 1.1rem;
      }

      .quick .apart {
        margin-inline-start: auto;
      }

      .empty {
        padding: var(--gw-space-6) var(--gw-space-4);
        color: var(--gw-color-text-secondary);
      }

      .detail {
        display: grid;
        gap: var(--gw-space-3);
        align-content: start;
        padding: var(--gw-space-3) 0 var(--gw-space-2);
      }

      .back {
        justify-self: start;
      }

      upkeep-held-card {
        background: var(--gw-color-surface-raised);
        border: var(--gw-border-width) solid var(--gw-color-border-normal);
        border-radius: var(--gw-radius-panel);
      }

      upkeep-held-card[data-urgent] {
        border-color: var(--gw-color-border-danger);
      }

      /* A permission's stuck answers sit at the pane's very foot, over its padding */
      [data-detail] upkeep-held-card {
        --upkeep-held-sticky-end: calc(-1 * var(--gw-space-6));
      }

      /* An item that is no longer open: read-only, with no answers */
      .closed {
        display: grid;
        gap: var(--gw-space-2);
        padding: var(--gw-space-3);
        background: var(--gw-color-surface-raised);
        border: var(--gw-border-width) solid var(--gw-color-border-normal);
        border-radius: var(--gw-radius-panel);
      }

      .closed h3 {
        margin: 0;
        color: var(--gw-color-text-strong);
        overflow-wrap: anywhere;
      }

      .closed p {
        margin: 0;
        overflow-wrap: anywhere;
      }

      .closed-meta {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1) var(--gw-space-2);
        align-items: center;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-xs);
      }

      .closed-line {
        font-weight: var(--gw-font-weight-strong);
      }

      .closed-summary {
        color: var(--gw-color-text-secondary);
      }

      .closed h3 code {
        font-family: var(--gw-font-mono, monospace);
      }

      .closed-command {
        font-family: var(--gw-font-mono, monospace);
        font-size: var(--gw-font-size-s);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }

      .closed-facts {
        display: grid;
        grid-template-columns: auto 1fr;
        gap: var(--gw-space-1) var(--gw-space-3);
        margin: 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }

      .closed-facts dd {
        margin: 0;
      }

      gw-alert {
        margin: var(--gw-space-3) var(--gw-space-3) 0;
      }
    `,
  ];

  declare private needing: OpenHeld;
  declare private opensOn: Scope;
  declare private filter: EntryFilter;
  declare private targeted: string | undefined;
  /** The row the keys last reached, which a Tab into the list lands on. */
  declare private focused: string | undefined;
  /** An item asked for that is no longer open, shown read-only while it's the one picked; no item when the server doesn't know it. */
  declare private closed:
    { readonly id: string; readonly item: Held | undefined } | undefined;

  private readonly roster = new Roster(this);
  private readonly marks = new ContextConsumer(this, {
    context: marksContext,
    subscribe: true,
  });
  private readonly homeCoordinator = new ContextConsumer(this, {
    context: homeContext,
    subscribe: true,
  });
  private readonly answers = new HeldAnswers(this);

  get holdsText() {
    return this.answers.holdsText;
  }
  private handled: unknown;
  private sheet: GwSheet | null = null;
  /** The rows as the last update drew them, for finding the one next to a row that has gone. */
  private last: ReadonlyArray<string> = [];
  /** Whether the focus still has to be put on a row, as it opens. */
  private placing = true;
  /** Whether gw-sheet is still to open, and put the focus on its close button, which the rows then take from it. */
  private opening = false;
  /** Whether the sheet had the focus before the last render. */
  private hadFocus = false;
  /** Whether what had the focus left the page, so it's owed somewhere in the sheet. */
  private lost = false;

  private readonly picked = new Picked(this, {
    param: "held",
    sheet: "decisions",
    mark: "upkeepDecisionFromList",
    widthKey: "upkeep.decisions.list.width",
    row: (id) => this.rowOf(id),
    enter: () => this.answerFor(),
    changed: (id) => {
      if (id !== this.closed?.id) this.closed = undefined;
    },
  });

  private readonly entries = memoised(
    (items: ReadonlyArray<Held>, handovers: Roster["handovers"]) =>
      entriesOf(items, handovers),
  );

  private readonly shown = memoised(
    (
      entries: ReadonlyArray<Entry>,
      filter: EntryFilter,
      opensOn: Scope,
      _names: Roster["names"],
    ) => shownEntries(entries, filter, opensOn, this.roster.nameOf, {}),
  );

  constructor() {
    super();
    this.needing = { items: [], connection: "unpaired" };
    this.opensOn = "all";
    this.filter = everything;
    this.targeted = undefined;
    this.focused = undefined;
    this.closed = undefined;

    this.addEventListener("keydown", this.onKey);

    new ContextConsumer(this, {
      context: heldContext,
      subscribe: true,
      callback: (value) => {
        this.needing = value;
      },
    });
  }

  protected override opened(remote: Remote) {
    this.roster.start(remote);
    this.calls.run(remote, this.watchWorkTime());
  }

  override connectedCallback() {
    super.connectedCallback();
    const sheet = this.closest("gw-sheet");

    this.sheet = sheet instanceof GwSheet ? sheet : null;
    this.opening = this.sheet !== null && !this.sheet.open;
    this.sheet?.addEventListener("keydown", this.onSheetKey);
    this.sheet?.addEventListener("focusin", this.onSheetFocus);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.sheet?.removeEventListener("keydown", this.onSheetKey);
    this.sheet?.removeEventListener("focusin", this.onSheetFocus);
  }

  run(effect: Effect.Effect<unknown, unknown, Services>) {
    const remote = this.remote.value;

    if (remote !== undefined) this.calls.run(remote, effect);
  }

  showing(item: Held) {
    const open = this.picked.selected;

    // A row filtered out of the list takes its page with it, and a narrow
    // window's page covers the list
    return (
      this.isConnected &&
      this.sheet?.open !== false &&
      this.rowOf(item.id) !== undefined &&
      (open === item.id ||
        ((item.kind === "permission" || quickChoiceOf(item) !== undefined) &&
          !(this.picked.narrow && open !== undefined)))
    );
  }

  async depart(id: HeldId, remove: () => void | Promise<void>) {
    await leave(
      this.rowOf(id),
      this.renderRoot.querySelector("[data-items]"),
      async () => {
        await remove();
        await this.updateComplete;
      },
    );
  }

  /** The split it opens on, read now and again when work time next changes. */
  private watchWorkTime() {
    return Effect.gen({ self: this }, function* () {
      const settings = yield* (yield* Infra.Service).settings();
      const runs = yield* Runs.Service;

      while (true) {
        const status = yield* runs.workTime();
        const now = yield* Clock.currentTimeMillis;

        this.opensOn = defaultScope(settings.quietFollowsWorkTime, status);

        yield* Effect.sleep(
          untilChange(DateTime.toEpochMillis(status.changesAt), now),
        );
      }
    }).pipe(Effect.ignore);
  }

  /** Everything open and unread, minus what was just answered here and the permissions a coordinator is answering. */
  private all() {
    return this.entries(
      this.answers.shown(this.needing.items).filter((item) => !answering(item)),
      this.roster.handovers,
    );
  }

  private visibleNow() {
    return this.shown(this.all(), this.filter, this.opensOn, this.roster.names);
  }

  /** The ids in the order they're drawn. */
  private order() {
    return groupsOf(this.visibleNow()).flatMap((group) =>
      group.entries.map((entry) => entry.id),
    );
  }

  private rowOf(id: string) {
    const row = this.renderRoot.querySelector(`li[data-held="${id}"]`);

    return row instanceof HTMLElement ? row : undefined;
  }

  /** The card of the one picked, once it has drawn. */
  private detailCard() {
    const card = this.renderRoot.querySelector(
      "[data-detail] upkeep-held-card",
    );

    return card instanceof HeldCard ? card : undefined;
  }

  private backButton() {
    const back = this.renderRoot.querySelector("[data-back]");

    return back instanceof HTMLElement ? back : undefined;
  }

  /** What takes the focus as a page opens: the card's answer, else the chevron back. A card jumped to with none takes it itself. */
  private async answerFor() {
    const card = this.detailCard();

    await card?.updateComplete;

    const answer = card?.answerTarget();

    if (answer !== undefined) return answer;

    if (card !== undefined && this.targeted === this.picked.selected) {
      card.tabIndex = -1;

      return card;
    }

    return this.backButton();
  }

  /** The row the Tab key lands on: the one the keys last reached, else the one picked, else the first. */
  private tabbable() {
    const order = this.order();

    return (
      [this.focused, this.picked.selected].find(
        (id) => id !== undefined && order.includes(id),
      ) ?? order[0]
    );
  }

  /** Puts the focus on the row the user asked for, else the first, once the sheet has opened; a person who has already put it in the sheet keeps it. */
  private place() {
    if (!this.placing) return;

    if (this.matches(":focus-within")) {
      this.placing = false;
      this.lost = false;

      return;
    }

    const order = this.order();
    const open = this.picked.selected;

    // A narrow window's page covers the list, so the page takes it, not its row
    if (
      this.picked.narrow &&
      open !== undefined &&
      (order.includes(open) || open === this.closed?.id)
    ) {
      void this.answerFor().then((found) => {
        found?.focus({ preventScroll: true });
        this.placing = !this.matches(":focus-within");
      });

      return;
    }

    const id = this.tabbable();
    const row = id === undefined ? undefined : this.rowOf(id);

    // The last one left with the focus on it: what says so takes it
    const target = row ?? (this.lost ? within(this, ".empty") : undefined);

    if (target === undefined) return;

    target.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
    this.placing = !this.matches(":focus-within");
    this.lost &&= this.placing;
  }

  /** gw-sheet puts the focus on its close button as it opens, so that is when the rows take it. */
  private readonly onSheetFocus = (event: FocusEvent) => {
    if (
      !event
        .composedPath()
        .some((target) => target instanceof Element && target.matches(".close"))
    )
      return;

    this.opening = false;
    this.place();
  };

  private focusRow(id: string) {
    this.focused = id;
    void this.updateComplete.then(() => {
      const row = this.rowOf(id);

      row?.focus();
      row?.scrollIntoView({ block: "nearest" });
    });
  }

  /** What Esc does in the search: clears it. False when there's nothing left to clear, so the sheet closes. */
  private backOutOfSearch() {
    if (this.filter.query === "") return false;

    this.filter = { ...this.filter, query: "" };

    return true;
  }

  /** Each row's answer last pressed, which shows it's working. */
  private readonly pressed = new Map<HeldId, string>();

  private answer(entry: Entry, answer: CardAnswer) {
    const item = heldOf(entry);

    if (item === undefined || this.answers.busy.has(item.id)) return;

    if (answer.choice !== undefined) this.pressed.set(item.id, answer.choice);

    this.answers.answer(item, answer);
  }

  private follow(link: Link, entry: Entry) {
    followLink(
      link,
      heldOf(entry)?.coordinator,
      this.open.value,
      this.selected.value,
    );
  }

  /** A row is picked, with the focus on its answer. */
  private openRow(id: string) {
    this.picked.pick(id);

    if (!this.picked.narrow)
      void this.answerFor().then((found) => found?.focus());
  }

  private readonly onKey = (event: KeyboardEvent) => {
    const path = event
      .composedPath()
      .filter((target) => target instanceof Element);

    const inside = (selector: string) =>
      path.some((target) => target.matches(selector));

    if (event.key === "Escape") {
      const menu = openMenu(this.renderRoot, path);

      if (menu !== undefined) {
        menu.close();
        event.stopPropagation();
        event.preventDefault();

        return;
      }

      if (inside("[data-search]") && this.backOutOfSearch()) {
        event.stopPropagation();
        event.preventDefault();

        return;
      }

      this.picked.escape(event);

      return;
    }

    if (
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.isComposing ||
      inside(owns) ||
      inside("[data-detail]")
    )
      return;

    const row = path.find(
      (target) =>
        target instanceof HTMLElement && target.dataset["held"] !== undefined,
    );

    const id = row instanceof HTMLElement ? row.dataset["held"] : undefined;

    const step = ["ArrowDown", "j"].includes(event.key)
      ? 1
      : ["ArrowUp", "k"].includes(event.key)
        ? -1
        : undefined;

    if (step !== undefined) {
      const next = neighbour(
        this.order(),
        id ?? this.focused ?? this.picked.selected,
        step,
      );

      if (next !== undefined) this.focusRow(next);

      event.preventDefault();

      return;
    }

    if (id === undefined || inside(presses)) return;

    if (event.key === "Enter" || event.key === " ") {
      this.openRow(id);
      event.preventDefault();
    }
  };

  /** Keys from the sheet's own header (its close button), which are outside this element. */
  private readonly onSheetKey = (event: KeyboardEvent) => {
    if (!event.composedPath().includes(this)) this.onKey(event);
  };

  private row(entry: Entry) {
    const now = Date.now();
    const item = heldOf(entry);
    const name = this.roster.nameOf(coordinatorOf(entry));
    const permission = item?.kind === "permission";

    return html`<li
      class="item"
      data-key=${entry.id}
      data-held=${entry.id}
      data-kind=${item?.kind ?? "handover"}
      data-area=${item?.area ?? ""}
      ?data-urgent=${item !== undefined && marksUrgent(item)}
      ?data-target=${this.targeted === entry.id}
      ?data-busy=${item !== undefined && this.answers.busy.has(item.id)}
      aria-current=${this.picked.selected === entry.id ? "true" : "false"}
      tabindex=${this.tabbable() === entry.id ? 0 : -1}
      @focus=${() => {
        this.focused = entry.id;
      }}
      @click=${() => this.openRow(entry.id)}
    >
      <div class="meta">
        <gw-chip size="xs">${chipOf(entry)}</gw-chip>
        <span
          >${withMark(
            markFor(this.marks.value, coordinatorOf(entry), name),
            name,
          )}</span
        >
        <span>${ageText(now, createdOf(entry))}</span>
        ${
          item !== undefined && marksUrgent(item)
            ? html`<gw-chip size="xs" tone="danger">Urgent</gw-chip>`
            : nothing
        }
      </div>
      <div class="title" data-title>
        ${
          item !== undefined && permission
            ? askerOf(item)
            : shortTitle(titleOfEntry(entry))
        }
      </div>
      ${
        item !== undefined && permission
          ? html`<div
              class=${item.permission === undefined ? "command" : "command sentence"}
            >
              ${
                item.permission === undefined
                  ? commandOf(item)
                  : spans(item.permission.sentence)
              }
            </div>`
          : nothing
      }
      ${
        item !== undefined &&
        permission &&
        whoHasIt(item, this.roster.nameOf) !== undefined
          ? html`<div class="command sentence" data-who>
              ${whoHasIt(item, this.roster.nameOf)}
            </div>`
          : nothing
      }
      ${item === undefined ? nothing : this.quick(item, entry)}
      ${this.refused(entry)}
      <gw-button
        class="more"
        size="xs"
        appearance="plain"
        variant="neutral"
        labels="hide"
        icon=${phDotsThreeVertical}
        label="More actions"
        title="More actions"
        aria-haspopup="menu"
        data-more
        data-menu-trigger
        >More actions</gw-button
      >
    </li>`;
  }

  /** The open row menu's actions, held from when it opened, so a redraw under it can't change what they act on. */
  private rowChoices: ReadonlyArray<HeldAction> = [];

  private openRowMenu(
    event: CustomEvent<{ target: Element }>,
    shown: ReadonlyArray<Entry>,
  ) {
    const menu = event.currentTarget;
    const id = event.detail.target.getAttribute("data-held");
    const entry = shown.find((each) => each.id === id);

    if (!(menu instanceof GwContextMenu) || entry === undefined) {
      event.preventDefault();

      return;
    }

    const item = heldOf(entry);

    this.rowChoices = heldActions(item, {
      name: this.roster.nameOf(coordinatorOf(entry)),
      sent: item && (this.answers.sent.get(item.id) ?? item.sent),
      me: this.needing?.signIn,
      answer: (answer) => this.answer(entry, answer),
      open: (link) => this.follow(link, entry),
      openChat: () => this.openChat(entry),
      // The message shows on the item's card, so its row is opened for it
      preview: () => {
        if (item === undefined) return;

        this.openRow(entry.id);
        this.answers.preview(item);
      },
    });
    menu.label = `Actions for ${item?.kind === "permission" ? askerOf(item) : titleOfEntry(entry)}`;
    menu.items = this.rowChoices;
  }

  private openChat(entry: Entry) {
    const open = this.open.value;

    open?.leaveThen(() => {
      this.selected.value?.select(coordinatorOf(entry));
      open.open("chat");
    });
  }

  /** A row's one-press answer, so an item needn't be opened: a permission's own buttons (the user presses; nothing is chosen for them), else the recommended choice. A press here answers and never opens the row. */
  private quick(item: Held, entry: Entry) {
    const busy = this.answers.busy.has(item.id);
    const stop = (event: Event) => event.stopPropagation();
    const full = isPullCall(item) ? reviewOf(item) : undefined;

    if (full !== undefined)
      return html`<gw-row class="quick" data-quick="review" @click=${stop}>
        <gw-button
          size="small"
          appearance="filled"
          variant="neutral"
          data-open=${full.place.kind}
          @click=${() => this.follow(full, entry)}
          >${full.label}</gw-button
        >
      </gw-row>`;

    if (item.kind === "permission")
      return html`<gw-row
        class="quick"
        role="group"
        aria-label="Answer this"
        data-quick="permission"
        @click=${stop}
      >
        ${rowAnswers(item, {
          busy,
          pressed: this.pressed.get(item.id),
          me: this.needing?.signIn,
          answer: (answer) => this.answer(entry, answer),
        })}
      </gw-row>`;

    const recommended = quickChoiceOf(item);

    return recommended === undefined
      ? nothing
      : html`<gw-row class="quick" data-quick="recommended" @click=${stop}>
          <span class="which">Recommended</span>
          <gw-button
            size="small"
            wrap
            data-do-it
            label=${`Do it: ${recommended.label}`}
            ?loading=${busy}
            @click=${() => this.answer(entry, { choice: recommended.id })}
            >${recommended.label}</gw-button
          >
        </gw-row>`;
  }

  /** Why a row's answer didn't go; the picked item's card says it instead. */
  private refused(entry: Entry) {
    const item = heldOf(entry);

    const why =
      item === undefined || this.picked.selected === entry.id
        ? undefined
        : this.answers.failures.get(item.id);

    return why === undefined
      ? nothing
      : html`<p class="refused" role="alert">${why}</p>`;
  }

  /** The one picked, as its card: the same card the rail draws, always open. */
  private card(entry: Entry) {
    const item = heldOf(entry);
    const name = this.roster.nameOf(coordinatorOf(entry));

    return keyed(
      entry.id,
      html`<upkeep-held-card
        marked
        detail
        expanded
        data-held=${entry.id}
        ?data-urgent=${item !== undefined && marksUrgent(item)}
        .entry=${entry}
        .name=${name}
        .age=${ageText(Date.now(), createdOf(entry))}
        .busy=${item !== undefined && this.answers.busy.has(item.id)}
        .failed=${item && this.answers.failures.get(item.id)}
        .draft=${(item && this.answers.drafts.get(item.id)) ?? ""}
        .sending=${item && this.answers.sending.get(item.id)}
        .sent=${item && this.answers.sent.get(item.id)}
        @answer=${(event: CustomEvent<CardAnswer>) =>
          this.answer(entry, event.detail)}
        @draft=${(event: CustomEvent<string>) => {
          if (item !== undefined) this.answers.draft(item.id, event.detail);
        }}
        @preview=${() => {
          if (item !== undefined) this.answers.preview(item);
        }}
        @send=${(event: CustomEvent<InboxPayload>) => {
          if (item !== undefined) this.answers.send(item, event.detail);
        }}
        @cancel-send=${() => {
          if (item !== undefined) this.answers.cancelSending(item.id);
        }}
        @open-link=${(event: CustomEvent<Link>) =>
          this.follow(event.detail, entry)}
        @open-chat=${() => this.openChat(entry)}
      ></upkeep-held-card>`,
    );
  }

  /** Reads an item asked for that is no longer open, then picks it, so its page shows how it was settled. */
  private lookUp(id: string) {
    this.run(
      Effect.flatMap(HeldService.Service, (held) =>
        held.get({ held: HeldId.make(id) }),
      ).pipe(
        Effect.map((item): Held | undefined => item),
        Effect.catchTag("HeldNotFound", () => Effect.succeed(undefined)),
        Effect.tap((item) =>
          Effect.sync(() => {
            this.closed = { id, item };
            this.picked.pick(id);
          }),
        ),
      ),
    );
  }

  /** An item that is no longer open, as a page that only reads: how it was settled, and what it asked. */
  private closedView(closed: NonNullable<Decisions["closed"]>) {
    const { item } = closed;

    if (item === undefined)
      return html`<gw-empty-state
        heading="Not found"
        data-closed=${closed.id}
        data-closed-missing
        >The server doesn't know this decision any more.</gw-empty-state
      >`;

    const now = Date.now();
    const context = item.kind === "permission" ? item.permission : undefined;

    return html`<article class="closed" data-closed=${item.id}>
      <div class="closed-meta">
        <gw-chip size="small">${kindLabel[item.kind]}</gw-chip>
        <gw-chip size="small" tone="neutral">Closed</gw-chip>
        <span
          >${withMark(
            markFor(
              this.marks.value,
              item.coordinator,
              this.roster.nameOf(item.coordinator),
            ),
            this.roster.nameOf(item.coordinator),
          )}</span
        >
      </div>
      <h3>
        ${
          context !== undefined
            ? spans(context.sentence)
            : item.kind === "permission"
              ? askerOf(item)
              : item.title
        }
      </h3>
      <p class="closed-line" data-closed-line>${closedLine(item)}</p>
      ${
        context !== undefined
          ? html`<upkeep-permission-details
              .context=${context}
              .work=${item.about.work}
              @open-link=${(event: CustomEvent<Link>) =>
                followLink(
                  event.detail,
                  item.coordinator,
                  this.open.value,
                  this.selected.value,
                )}
            ></upkeep-permission-details>`
          : item.kind === "permission"
            ? html`<code class="closed-command">${commandOf(item)}</code>`
            : item.summary.trim() === ""
              ? nothing
              : html`<p class="closed-summary">${item.summary}</p>`
      }
      <dl class="closed-facts">
        <dt>Asked</dt>
        <dd>${ageText(now, DateTime.toEpochMillis(item.createdAt))}</dd>
        ${
          item.settledAt === undefined
            ? nothing
            : html`<dt>Closed</dt>
                <dd>
                  ${ageText(now, DateTime.toEpochMillis(item.settledAt))}
                </dd>`
        }
      </dl>
    </article>`;
  }

  /** An item the user asked for is shown: the filter changes to include it, and it is picked, scrolled to, takes the focus and is marked. Then the page keeps something picked: the first on a wide screen, the next when the one picked is answered, the list on a narrow one. */
  override willUpdate() {
    this.hadFocus = this.matches(":focus-within");

    const target = this.open.value?.target;

    const asked = target?.area === "decisions" ? target.params : undefined;
    const wanted = asked?.held;

    // Show all from the right column: this coordinator's items, whatever the area
    if (
      wanted === undefined &&
      asked?.coordinator !== undefined &&
      this.handled !== target
    ) {
      this.handled = target;
      this.filter = {
        ...everything,
        split: "all",
        coordinator: asked.coordinator,
      };
    }

    if (wanted !== undefined && this.handled !== target) {
      const everyone = this.all();

      if (everyone.some((entry) => entry.id === wanted)) {
        this.handled = target;
        this.filter = revealing(
          this.filter,
          everyone,
          wanted,
          this.opensOn,
          this.roster.nameOf,
        );

        this.picked.pick(wanted);
        this.focused = wanted;
        this.targeted = wanted;

        // Its row is hidden behind its page on a narrow window
        if (this.picked.narrow) this.placing = true;

        void this.updateComplete.then(() => {
          const row = this.rowOf(wanted);

          row?.scrollIntoView({ block: "center" });

          if (!this.picked.narrow) row?.focus({ preventScroll: true });

          setTimeout(() => {
            if (this.targeted === wanted) this.targeted = undefined;
          }, 2500);
        });
      } else if (this.needing.connection === "connected") {
        // No longer open: the server's own record of it, read-only
        this.handled = target;
        this.lookUp(wanted);
      }
    }

    if (this.needing.connection !== "connected") return;

    const order = this.order();
    const chosen = this.picked.selected;

    if (
      chosen !== undefined &&
      chosen !== this.closed?.id &&
      !order.includes(chosen)
    ) {
      if (this.picked.narrow) this.picked.back();
      else {
        const at = this.last.indexOf(chosen);

        this.picked.select(
          at < 0
            ? order[0]
            : [
                ...this.last.slice(at + 1),
                ...this.last.slice(0, at).toReversed(),
              ].find((id) => order.includes(id)),
        );
      }
    } else if (chosen === undefined && !this.picked.narrow)
      this.picked.select(order[0]);

    // A row that has gone hands its place as the one the keys reached to the next
    if (this.focused !== undefined && !order.includes(this.focused))
      this.focused = this.picked.selected ?? order[0];

    this.last = order;
  }

  override updated() {
    this.toggleAttribute("data-narrow", this.picked.narrow);
    this.dataset["page"] = this.picked.narrow ? this.picked.page : "split";
    this.dataset["selected"] = this.picked.selected ?? "";

    if (this.opening) return;

    // A row that lit moved in the list lost its focus, as does what had it as it leaves
    if (this.hadFocus && document.activeElement === document.body) {
      this.placing = true;
      this.lost = true;
    }

    this.place();
  }

  private options(entries: ReadonlyArray<Entry>) {
    const countWith = (change: Partial<EntryFilter>) =>
      shownEntries(
        entries,
        { ...this.filter, ...change },
        this.opensOn,
        this.roster.nameOf,
      ).length;

    const byKind = countsOf(
      shownEntries(entries, this.filter, this.opensOn, this.roster.nameOf, {
        ignoreCategory: true,
      }),
    );

    const total = [...byKind.values()].reduce((sum, count) => sum + count, 0);
    const split = splitOf(this.filter, this.opensOn);

    const coordinators = [
      ...new Set([
        ...entries.map(coordinatorOf),
        ...(this.filter.coordinator === undefined
          ? []
          : [this.filter.coordinator]),
      ]),
    ].toSorted((a, b) => {
      const place = (id: CoordinatorId) =>
        placeOf(
          { id, state: this.roster.stateOf(id) },
          this.homeCoordinator.value,
        );

      return (
        place(a) - place(b) ||
        this.roster.nameOf(a).localeCompare(this.roster.nameOf(b))
      );
    });

    return {
      area: [
        ...splitLabels.map((option): MenuItem => ({
          value: `area:${option.id}`,
          label: `${option.label} ${countWith({ split: option.id })}`,
          checked: split === option.id,
          group: "Area",
        })),
        {
          value: "coordinator:",
          label: `Everyone ${countWith({ coordinator: undefined })}`,
          checked: this.filter.coordinator === undefined,
          group: "Coordinator",
        },
        ...coordinators.map((id): MenuItem => ({
          value: `coordinator:${id}`,
          label: `${this.roster.nameOf(id)} ${countWith({ coordinator: id })}`,
          mark: markFor(this.marks.value, id, this.roster.nameOf(id)),
          checked: this.filter.coordinator === id,
          group: "Coordinator",
        })),
      ],
      /** What the menu's button says is set: the area, and the coordinator when it's one. */
      areaLabel: `${splitLabels.find((option) => option.id === split)?.label ?? ""}${
        this.filter.coordinator === undefined
          ? ""
          : ` · ${this.roster.nameOf(this.filter.coordinator)}`
      }`,
      kinds: [
        { value: "all", label: `All ${total}` },
        ...categories.flatMap(({ id, short }): Segment[] => {
          const count = byKind.get(id) ?? 0;

          return count === 0 ? [] : [{ value: id, label: `${short} ${count}` }];
        }),
      ],
    };
  }

  /** A pick in the area menu: the area, or the coordinator to show. */
  private pick(value: string) {
    const [kind, id = ""] = value.split(":");

    if (kind === "area")
      this.filter = {
        ...this.filter,
        split: splitLabels.find((each) => each.id === id)?.id,
      };

    if (kind === "coordinator")
      this.filter = {
        ...this.filter,
        coordinator: this.all()
          .map(coordinatorOf)
          .find((each) => each === id),
      };
  }

  private bar(shownCount: number, entries: ReadonlyArray<Entry>) {
    const choices = this.options(entries);

    const kind =
      this.filter.category !== undefined &&
      choices.kinds.some((each) => each.value === this.filter.category)
        ? this.filter.category
        : "all";

    return html`<div class="bar" data-bar>
      <div class="row">
        <gw-segmented
          overflow
          size="small"
          label="Kind"
          data-kind-bar
          .options=${choices.kinds}
          .value=${kind}
          @change=${(event: Event) => {
            this.filter = {
              ...this.filter,
              category: categories.find((each) => each.id === valueOf(event))
                ?.id,
            };
          }}
        ></gw-segmented>
      </div>
      <div class="row">
        <gw-menu-button
          size="small"
          appearance="outlined"
          heading="Show"
          label=${choices.areaLabel}
          ?active=${this.filter.coordinator !== undefined}
          data-area-menu
          data-split=${splitOf(this.filter, this.opensOn)}
          .items=${choices.area}
          @select=${(event: CustomEvent<{ value: string }>) =>
            this.pick(event.detail.value)}
        ></gw-menu-button>
        <gw-input
          size="small"
          type="search"
          label="Search decisions"
          label-hidden
          placeholder="Search"
          icon=${phMagnifyingGlass}
          data-search
          .value=${this.filter.query}
          @input=${(event: Event) => {
            this.filter = { ...this.filter, query: valueOf(event) };
          }}
        ></gw-input>
        <span class="count" data-count role="status">${shownCount}</span>
      </div>
    </div>`;
  }

  override render() {
    const entries = this.all();
    const shown = this.visibleNow();
    const groups = groupsOf(shown);
    const connected = this.needing.connection === "connected";
    const problem = problems[this.needing.connection];
    const chosen = this.picked.selected;
    const entry = shown.find((each) => each.id === chosen);

    const closed =
      this.closed !== undefined && this.closed.id === chosen
        ? this.closed
        : undefined;

    return html`<gw-split-layout
      page=${this.picked.page}
      storage-key="upkeep.decisions.list.width"
      list-label="Decisions"
      detail-label="Decision"
      @back=${this.picked.onBack}
      @before-focus=${this.picked.onBeforeFocus}
      @toggle=${this.picked.leaving.onToggle}
    >
      <div class="list" slot="list">
        ${this.bar(shown.length, entries)}
        ${
          problem === undefined
            ? nothing
            : html`<gw-alert tone="warning" data-problem>${problem}</gw-alert>`
        }
        ${
          shown.length === 0 && connected
            ? html`<p class="empty" tabindex="-1">
                Nothing is held under this view.
              </p>`
            : html`<gw-context-menu
                targets="li.item"
                @open=${(event: CustomEvent<{ target: Element }>) =>
                  this.openRowMenu(event, shown)}
                @select=${(event: CustomEvent<{ value: string }>) =>
                  this.rowChoices
                    .find((action) => action.value === event.detail.value)
                    ?.run()}
              >
                <ul class="items" data-items aria-busy=${!connected}>
                  ${repeat(
                    groups,
                    (group) => group.category,
                    (group) =>
                      html`<li
                          class="heading"
                          data-key=${`heading:${group.category}`}
                          data-heading=${group.category}
                          role="presentation"
                        >
                          ${group.heading} · ${group.entries.length}
                        </li>
                        ${repeat(
                          group.entries,
                          (each) => each.id,
                          (each) => this.row(each),
                        )}`,
                  )}
                </ul>
              </gw-context-menu>`
        }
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
                  label="Back to the decisions"
                  title="Back to the decisions"
                  icon=${phCaretLeft}
                  data-back
                  @click=${() => this.picked.back()}
                  >Back to the decisions</gw-button
                >`
              : nothing
          }
          ${
            closed !== undefined
              ? this.closedView(closed)
              : entry === undefined
                ? shown.length === 0 && connected
                  ? html`<gw-empty-state heading="Nothing waiting on you"
                      >Nothing is held under this view.</gw-empty-state
                    >`
                  : nothing
                : this.card(entry)
          }`,
        )}
      </div>
    </gw-split-layout>`;
  }
}

if (customElements.get("upkeep-decisions") === undefined)
  customElements.define("upkeep-decisions", Decisions);
