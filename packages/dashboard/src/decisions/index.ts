/**
 * The Decisions sheet, `<upkeep-decisions>`: everything waiting on him, the
 * same things the Needs-you column lists, in one place with room to find
 * them. A bar stays at the top (Personal, Work and All, a kind filter with
 * counts, and a search); under it the list is grouped by kind, a heading for
 * each, one compact card per item (`<upkeep-held-card>`, the card the rail
 * uses). Only the open card grows. The held items come from the page's one
 * feed; the unread handovers beside them from the same stream the rail uses.
 *
 * Opening it for an item always shows that item: the filter is changed to one
 * that includes it, the item is opened, scrolled to, highlighted and focused.
 *
 * Answering says so in a toast, never in the list: the answered card fades and
 * the ones after it close the gap, and focus moves on to the next card, so a
 * run of answers never shoves anything down. Opening it puts the focus on the
 * first card (gw-sheet puts it on its close button, so it's moved on from
 * there once), and the keys work from anywhere in the sheet but a field: j, k
 * or the arrows move between cards, Space opens or closes one, Enter arms the
 * recommended answer and a second Enter gives it, Esc backs out of that
 * first, then closes the open card, then the sheet. In the search, Esc clears
 * it, then leaves search mode on a phone, then the sheet closes.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-control-bar.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import type { Segment } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { sheetQuery } from "@timmo001/groundwork-ui";
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import * as Infra from "@upkeep/api/infra/Service";
import type { Held, InboxPayload } from "@upkeep/api/held/Schema";
import type { HeldId } from "@upkeep/api/ids";
import * as Runs from "@upkeep/api/runs/Service";
import { Clock, DateTime, Duration, Effect } from "effect";
import { css, html, nothing, unsafeCSS } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { phMagnifyingGlass, phX } from "../icons.ts";
import { memoised } from "../live/support.ts";
import { type OpenHeld, heldContext } from "../shell/held.ts";
import type { Remote } from "../shell/remote.ts";
import { Sheet, sheetStyles, valueOf, type Services } from "../search/sheet.ts";
import { type AnswerHost, HeldAnswers } from "./answers.ts";
import { type CardAnswer } from "./card.ts";
import "./card.ts";
import { leave } from "./leave.ts";
import { followLink } from "./links.ts";
import { Roster } from "./roster.ts";
import {
  ageText,
  categories,
  coordinatorOf,
  countsOf,
  createdOf,
  type Entry,
  entriesOf,
  type EntryFilter,
  everything,
  groupsOf,
  heldOf,
  type Link,
  neighbour,
  recommendedChoice,
  revealing,
  type Split,
  shownEntries,
  splitOf,
  type WorkTime,
} from "./view.ts";

const problems: Partial<Record<OpenHeld["connection"], string>> = {
  refused: "The server refused this page's token. Pair it again.",
  unreachable: "The server isn't answering. Trying again.",
};

/** A wait that can't spin: at least a minute, and never more than a timer can hold. */
const untilChange = (changesAtMs: number, nowMs: number) =>
  Duration.millis(Math.min(Math.max(changesAtMs - nowMs, 60_000), 2 ** 31 - 1));

/** How long a first Enter waits for its second. */
const armedFor = 4000;

const splitLabels: ReadonlyArray<{
  readonly id: Split;
  readonly label: string;
}> = [
  { id: "personal", label: "Personal" },
  { id: "work", label: "Work" },
  { id: "all", label: "All" },
];

/** The phone layout, where the search is a button that opens its field. */
const phone = unsafeCSS(sheetQuery());

/** Fields and controls that own their keys: the list's own keys leave them alone. */
const owns =
  "input, textarea, select, gw-input, gw-menu-button, gw-segmented, [contenteditable]";

/** Controls Space and Enter press. */
const presses = "button, a[href], gw-button, summary, [role=button]";

export class Decisions extends Sheet implements AnswerHost {
  static override readonly properties = {
    needing: { state: true },
    workTime: { state: true },
    filter: { state: true },
    openId: { state: true },
    focused: { state: true },
    armed: { state: true },
    targeted: { state: true },
    searching: { state: true },
  };

  static override readonly styles = [
    sheetStyles,
    css`
      :host {
        margin: calc(var(--gw-space-4) * -1);
        padding: 0;
      }

      /* The bar holds its place while the list scrolls under it, up to the sheet's own padding so nothing shows above it */
      .bar {
        position: sticky;
        inset-block-start: calc(var(--gw-space-4) * -1);
        z-index: 1;
        padding: var(--gw-space-2) var(--gw-space-4);
        background: var(--gw-color-surface-default);
        border-block-end: 1px solid var(--gw-color-border-quiet);
      }

      gw-control-bar {
        --gw-control-bar-gap: var(--gw-space-2);
        --gw-control-bar-row-gap: var(--gw-space-2);
      }

      /* A short search, so the area and the search fit one row under the kinds */
      gw-input {
        inline-size: 8rem;
      }

      .find,
      .close-find {
        display: none;
      }

      /* On a phone the bar is two rows, kinds then the area with the search (the bar's phone parts, as its docs set out); the search is a button that opens its field in the area's place */
      @media ${phone} {
        gw-control-bar::part(bar) {
          grid-template-columns: minmax(0, 1fr) auto;
        }

        gw-control-bar::part(middle) {
          grid-column: 1 / -1;
          grid-row: 1;
        }

        gw-control-bar::part(start) {
          grid-column: 1;
          grid-row: 2;
          justify-content: flex-start;
        }

        gw-control-bar::part(end) {
          grid-column: 2;
          grid-row: 2;
        }

        [data-searching] gw-control-bar::part(end) {
          grid-column: 1 / -1;
        }

        .find {
          display: inline-flex;
        }

        gw-input {
          display: none;
        }

        [data-searching] .find {
          display: none;
        }

        [data-searching] gw-input {
          display: block;
          flex: 1 1 auto;
          inline-size: auto;
          min-inline-size: 10rem;
        }

        [data-searching] .close-find {
          display: inline-flex;
        }

        /* The close button clears and leaves, so the field's own clear would be a second × beside it */
        [data-searching] gw-input input::-webkit-search-cancel-button {
          display: none;
        }

        [data-searching] [data-split-bar] {
          display: none;
        }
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

      .list {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
        padding: var(--gw-space-3) var(--gw-space-4) var(--gw-space-6);
      }

      .heading {
        margin-block: var(--gw-space-2) 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-xs);
        font-weight: var(--gw-font-weight-strong);
        letter-spacing: 0.04em;
        text-transform: uppercase;
      }

      .heading:first-child {
        margin-block-start: 0;
      }

      .item {
        scroll-margin-block: 4.5rem var(--gw-space-4);
        background: var(--gw-color-surface-raised);
        border: 1px solid var(--gw-color-border-normal);
        border-radius: var(--gw-radius-panel);
      }

      .item:focus-visible {
        outline: var(--gw-focus-width, 2px) solid var(--gw-color-focus);
        outline-offset: var(--gw-focus-offset, 2px);
      }

      .item[data-urgent] {
        border-color: var(--gw-color-border-danger);
      }

      .item[data-open] {
        border-color: var(--gw-color-border-accent);
      }

      /* The item he asked for, marked for a moment */
      .item[data-target] {
        animation: target var(--gw-motion-slow, 350ms) ease-out 2 alternate;
        outline: 2px solid var(--gw-color-border-accent);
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

      gw-alert {
        margin: var(--gw-space-3) var(--gw-space-4) 0;
      }
    `,
  ];

  declare private needing: OpenHeld;
  declare private workTime: WorkTime;
  declare private filter: EntryFilter;
  declare private openId: string | undefined;
  declare private focused: string | undefined;
  declare private armed:
    { readonly id: string; readonly choice: string } | undefined;
  declare private targeted: string | undefined;
  declare private searching: boolean;

  private readonly roster = new Roster(this);
  private readonly answers = new HeldAnswers(this);
  private armTimer: ReturnType<typeof setTimeout> | undefined;
  private handled: unknown;
  private sheet: GwSheet | null = null;
  /** Whether the focus still has to be put on a card, as it opens. */
  private placing = true;
  /** Whether gw-sheet is still to open, and put the focus on its close button, which the cards then take from it. */
  private opening = false;
  /** Whether a card had the focus before the last render. */
  private hadFocus = false;

  private readonly entries = memoised(
    (items: ReadonlyArray<Held>, handovers: Roster["handovers"]) =>
      entriesOf(items, handovers),
  );

  private readonly shown = memoised(
    (
      entries: ReadonlyArray<Entry>,
      filter: EntryFilter,
      workTime: WorkTime,
      _names: Roster["names"],
    ) => shownEntries(entries, filter, workTime, this.roster.nameOf, {}),
  );

  constructor() {
    super();
    this.needing = { items: [], connection: "unpaired" };
    this.workTime = { follows: false, working: false };
    this.filter = everything;
    this.openId = undefined;
    this.focused = undefined;
    this.armed = undefined;
    this.targeted = undefined;
    this.searching = false;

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
    clearTimeout(this.armTimer);
  }

  run(effect: Effect.Effect<unknown, unknown, Services>) {
    const remote = this.remote.value;

    if (remote !== undefined) this.calls.run(remote, effect);
  }

  async depart(id: HeldId, remove: () => void | Promise<void>) {
    const order = this.order();
    const at = order.indexOf(id);
    const next = order[at + 1] ?? order[at - 1];
    const held = this.card(id)?.matches(":focus-within") === true;

    await leave(
      this.card(id),
      this.renderRoot.querySelector("[data-items]"),
      async () => {
        await remove();
        await this.updateComplete;
      },
    );

    if (this.openId === id) this.openId = undefined;

    if (held && next !== undefined) this.focusCard(next);
  }

  /** Whether it's work time, read now and again when it next changes. */
  private watchWorkTime() {
    return Effect.gen({ self: this }, function* () {
      const settings = yield* (yield* Infra.Service).settings();
      const runs = yield* Runs.Service;

      while (true) {
        const status = yield* runs.workTime();
        const now = yield* Clock.currentTimeMillis;

        this.workTime = {
          follows: settings.quietFollowsWorkTime,
          working: status.workTime && !status.away,
        };

        yield* Effect.sleep(
          untilChange(DateTime.toEpochMillis(status.changesAt), now),
        );
      }
    }).pipe(Effect.ignore);
  }

  /** Everything open and unread, minus what was just answered here. */
  private all() {
    return this.entries(
      this.answers.shown(this.needing.items),
      this.roster.handovers,
    );
  }

  private visibleNow() {
    return this.shown(
      this.all(),
      this.filter,
      this.workTime,
      this.roster.names,
    );
  }

  /** The ids in the order they're drawn. */
  private order() {
    return groupsOf(this.visibleNow()).flatMap((group) =>
      group.entries.map((entry) => entry.id),
    );
  }

  private card(id: string) {
    return this.renderRoot.querySelector(`li[data-held="${id}"]`);
  }

  private focusCard(id: string) {
    this.focused = id;
    void this.updateComplete.then(() => {
      const row = this.card(id);

      if (row instanceof HTMLElement) {
        row.focus();
        row.scrollIntoView({ block: "nearest" });
      }
    });
  }

  /** Puts the focus on the card he asked for, else the first, once the sheet has opened; a person who has already put it in the sheet keeps it. */
  private place() {
    if (!this.placing) return;

    if (this.matches(":focus-within")) {
      this.placing = false;

      return;
    }

    const order = this.order();

    const id =
      this.focused !== undefined && order.includes(this.focused)
        ? this.focused
        : order[0];

    const row = id === undefined ? null : this.card(id);

    if (!(row instanceof HTMLElement)) return;

    row.focus({ preventScroll: true });
    this.placing = !this.matches(":focus-within");
  }

  /** gw-sheet puts the focus on its close button as it opens, so that is when the cards take it. */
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

  /** Moves focus to the search button once the field behind it is gone. */
  private focusSearchOpen() {
    void this.updateComplete.then(() => {
      const button = this.renderRoot.querySelector("[data-search-open]");

      if (button instanceof HTMLElement) button.focus();
    });
  }

  /** What Esc does in the search: clears it, then leaves search mode. False when there's nothing left to back out of, so the sheet closes. */
  private backOutOfSearch() {
    if (this.filter.query !== "") this.filter = { ...this.filter, query: "" };
    else if (this.searching) {
      this.searching = false;
      this.focusSearchOpen();
    } else return false;

    return true;
  }

  private arm(
    next: { readonly id: string; readonly choice: string } | undefined,
  ) {
    clearTimeout(this.armTimer);
    this.armed = next;

    if (next !== undefined)
      this.armTimer = setTimeout(() => {
        this.armed = undefined;
      }, armedFor);
  }

  private toggle(id: string) {
    const opening = this.openId !== id;

    this.openId = opening ? id : undefined;
    this.arm(undefined);

    if (opening)
      void this.updateComplete.then(() =>
        this.card(id)?.scrollIntoView({ block: "nearest" }),
      );
  }

  private entry(id: string) {
    return this.all().find((each) => each.id === id);
  }

  private answer(entry: Entry, answer: CardAnswer) {
    const item = heldOf(entry);

    if (item !== undefined) this.answers.answer(item, answer);
  }

  private follow(link: Link, entry: Entry) {
    followLink(
      link,
      heldOf(entry)?.coordinator,
      this.open.value,
      this.selected.value,
    );
  }

  private readonly onKey = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing)
      return;

    const path = event
      .composedPath()
      .filter((target) => target instanceof Element);

    const inside = (selector: string) =>
      path.some((target) => target.matches(selector));

    const item = path.find(
      (target) =>
        target instanceof HTMLElement && target.dataset["held"] !== undefined,
    );

    const id = item instanceof HTMLElement ? item.dataset["held"] : undefined;

    if (event.key === "Escape") {
      if (inside("[data-search]")) {
        if (!this.backOutOfSearch()) return;
      } else if (this.armed !== undefined) this.arm(undefined);
      else if (this.openId !== undefined) this.openId = undefined;
      else return;

      event.stopPropagation();
      event.preventDefault();

      return;
    }

    if (inside(owns)) return;

    const step = ["ArrowDown", "j"].includes(event.key)
      ? 1
      : ["ArrowUp", "k"].includes(event.key)
        ? -1
        : undefined;

    if (step !== undefined) {
      const next = neighbour(this.order(), id ?? this.focused, step);

      if (next !== undefined) this.focusCard(next);

      event.preventDefault();

      return;
    }

    if (id === undefined || inside(presses)) return;

    if (event.key === " ") {
      this.toggle(id);
      event.preventDefault();
    }

    if (event.key === "Enter") {
      const entry = this.entry(id);
      const held = entry === undefined ? undefined : heldOf(entry);

      const recommended =
        held === undefined ? undefined : recommendedChoice(held);

      event.preventDefault();

      if (entry === undefined || recommended === undefined)
        return this.toggle(id);

      if (this.armed?.id === id) {
        this.arm(undefined);
        this.answer(entry, { choice: recommended.id });
      } else this.arm({ id, choice: recommended.id });
    }
  };

  /** Keys from the sheet's own header (its close button), which are outside this element. */
  private readonly onSheetKey = (event: KeyboardEvent) => {
    if (!event.composedPath().includes(this)) this.onKey(event);
  };

  private cardFor(entry: Entry, order: ReadonlyArray<string>) {
    const now = Date.now();
    const open = this.openId === entry.id;
    const item = heldOf(entry);
    const name = this.roster.nameOf(coordinatorOf(entry));

    return html`<li
      class="item"
      data-key=${entry.id}
      data-held=${entry.id}
      data-kind=${item?.kind ?? "handover"}
      data-area=${item?.area ?? ""}
      ?data-urgent=${item?.urgent === true}
      ?data-open=${open}
      ?data-target=${this.targeted === entry.id}
      tabindex=${(this.focused !== undefined && order.includes(this.focused) ? this.focused : order[0]) === entry.id ? 0 : -1}
      @focus=${() => {
        this.focused = entry.id;
      }}
    >
      <upkeep-held-card
        .entry=${entry}
        .name=${name}
        .age=${ageText(now, createdOf(entry))}
        .expanded=${open}
        .busy=${item !== undefined && this.answers.busy.has(item.id)}
        .armed=${this.armed?.id === entry.id ? this.armed.choice : undefined}
        .draft=${(item && this.answers.drafts.get(item.id)) ?? ""}
        .sending=${item && this.answers.sending.get(item.id)}
        .sent=${item && this.answers.sent.get(item.id)}
        @toggle=${() => this.toggle(entry.id)}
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
        @open-chat=${() => {
          this.selected.value?.select(coordinatorOf(entry));
          this.open.value?.open("chat");
        }}
      ></upkeep-held-card>
    </li>`;
  }

  /** An item he asked for is shown: the filter changes to include it, and it opens, scrolls into view, takes the focus and is marked. */
  override willUpdate() {
    this.hadFocus = this.matches(":focus-within");

    const target = this.open.value?.target;

    const wanted =
      target?.area === "decisions" ? target.params.held : undefined;

    if (wanted === undefined || this.handled === target) return;

    const everyone = this.all();

    if (!everyone.some((entry) => entry.id === wanted)) return;

    this.handled = target;
    this.filter = revealing(
      this.filter,
      everyone,
      wanted,
      this.workTime,
      this.roster.nameOf,
    );
    this.openId = wanted;
    this.focused = wanted;
    this.targeted = wanted;

    void this.updateComplete.then(() => {
      const row = this.card(wanted);

      if (row instanceof HTMLElement) {
        row.scrollIntoView({ block: "center" });
        row.focus({ preventScroll: true });
      }

      setTimeout(() => {
        if (this.targeted === wanted) this.targeted = undefined;
      }, 2500);
    });
  }

  override updated() {
    if (this.opening) return;

    // A card that lit moved in the list lost its focus
    if (this.hadFocus && document.activeElement === document.body)
      this.placing = true;

    this.place();
  }

  private options(entries: ReadonlyArray<Entry>) {
    const countIn = (split: Split) =>
      shownEntries(
        entries,
        { ...this.filter, split },
        this.workTime,
        this.roster.nameOf,
      ).length;

    const byKind = countsOf(
      shownEntries(entries, this.filter, this.workTime, this.roster.nameOf, {
        ignoreCategory: true,
      }),
    );

    const total = [...byKind.values()].reduce((sum, count) => sum + count, 0);

    return {
      split: splitLabels.map((option): Segment => ({
        value: option.id,
        label: `${option.label} ${countIn(option.id)}`,
      })),
      kinds: [
        { value: "all", label: `All ${total}` },
        ...categories.flatMap(({ id, short }): Segment[] => {
          const count = byKind.get(id) ?? 0;

          return count === 0 ? [] : [{ value: id, label: `${short} ${count}` }];
        }),
      ],
    };
  }

  override render() {
    const entries = this.all();
    const shown = this.visibleNow();
    const groups = groupsOf(shown);

    const order = groups.flatMap((group) =>
      group.entries.map((entry) => entry.id),
    );

    const choices = this.options(entries);
    const selected = this.selected.value?.coordinator;
    const split = splitOf(this.filter, this.workTime);
    const connected = this.needing.connection === "connected";

    const problem = problems[this.needing.connection];

    const kind =
      this.filter.category !== undefined &&
      choices.kinds.some((each) => each.value === this.filter.category)
        ? this.filter.category
        : "all";

    return html`<div
        class="bar"
        data-bar
        ?data-searching=${this.searching || this.filter.query !== ""}
      >
        <gw-control-bar label="Filter decisions">
          <gw-segmented
            slot="start"
            size="small"
            label="Area"
            data-split-bar
            .options=${choices.split}
            .value=${split}
            @change=${(event: Event) => {
              this.filter = {
                ...this.filter,
                split: splitLabels.find((each) => each.id === valueOf(event))
                  ?.id,
              };
            }}
          ></gw-segmented>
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
          ${
            selected === undefined
              ? nothing
              : html`<gw-button
                  slot="end"
                  size="small"
                  appearance="outlined"
                  variant="neutral"
                  toggle
                  ?pressed=${this.filter.coordinator !== undefined}
                  data-only-selected
                  data-overflow
                  @click=${() => {
                    this.filter = {
                      ...this.filter,
                      coordinator:
                        this.filter.coordinator === undefined
                          ? selected
                          : undefined,
                    };
                  }}
                  >Only ${this.roster.nameOf(selected)}</gw-button
                >`
          }
          <gw-button
            slot="end"
            class="find"
            size="small"
            appearance="outlined"
            variant="neutral"
            labels="hide"
            label="Search decisions"
            icon=${phMagnifyingGlass}
            data-search-open
            @click=${() => {
              this.searching = true;
              void this.updateComplete.then(() => {
                this.renderRoot.querySelector("gw-input")?.focus();
              });
            }}
          ></gw-button>
          <gw-input
            slot="end"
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
          <gw-button
            slot="end"
            class="close-find"
            size="small"
            appearance="plain"
            variant="neutral"
            labels="hide"
            label="Close search"
            icon=${phX}
            data-search-close
            @click=${() => {
              this.searching = false;
              this.filter = { ...this.filter, query: "" };
              this.focusSearchOpen();
            }}
          ></gw-button>
          <span slot="end" class="count" data-count role="status"
            >${shown.length}</span
          >
        </gw-control-bar>
      </div>
      ${
        problem === undefined
          ? nothing
          : html`<gw-alert tone="warning" data-problem>${problem}</gw-alert>`
      }
      ${
        shown.length === 0 && connected
          ? html`<gw-empty-state heading="Nothing waiting on you"
              >Nothing is held under this view.</gw-empty-state
            >`
          : html`<ul class="list" data-items aria-busy=${!connected}>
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
                      (entry) => entry.id,
                      (entry) => this.cardFor(entry, order),
                    )}`,
              )}
            </ul>`
      }`;
  }
}

if (customElements.get("upkeep-decisions") === undefined)
  customElements.define("upkeep-decisions", Decisions);
