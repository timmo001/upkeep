/**
 * The line above the message box while agents the chat's session started run:
 * how many, the first one's name and what it does, on a `gw-expansion` that
 * opens to their cards, the same cards the transcript draws. One agent is just
 * its card. Escape or a press outside closes it, and while the pointer or
 * focus is in the open line its rows stay where they are.
 *
 * The open panel lies over the chat and grows upwards from the heading, which
 * stays put: `gw-expansion` only opens downwards, so its `<details>` is
 * turned bottom up and lifted out of the flow here.
 */
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import { GwExpansion } from "@timmo001/groundwork-ui/gw-expansion.ts";
import type { SessionId } from "@upkeep/api/ids";
import {
  css,
  html,
  nothing,
  type ReactiveController,
  type ReactiveControllerHost,
} from "lit";
import { live } from "lit/directives/live.js";
import { createRef, ref } from "lit/directives/ref.js";
import { type AgentsView, cardList } from "./agent-card.ts";
import { type Card, lineOrder, summaryOf } from "./agents.ts";
import { keyboardUp } from "./lane.ts";

/**
 * Whether focus is on a wrapper round the line, the body or a `main` that
 * takes focus, as after a press on nothing, rather than on a control.
 */
const tookFocusFrom = (line: Element) => {
  let focused = document.activeElement;

  while (focused?.shadowRoot?.activeElement != null)
    focused = focused.shadowRoot.activeElement;

  for (
    let node: Node | null = line;
    node !== null;
    node = node instanceof ShadowRoot ? node.host : node.parentNode
  )
    if (node === focused) return true;

  return focused === null;
};

export class AgentLine implements ReactiveController {
  private readonly host: ReactiveControllerHost;
  private open = false;
  /** The order the cards are drawn in, to hold while the line is being used. */
  private shown: ReadonlyArray<SessionId> = [];
  private readonly element = createRef<HTMLElement>();
  private readonly resizing = new ResizeObserver(() => {
    cancelAnimationFrame(this.fitting);
    this.fitting = requestAnimationFrame(() => this.fit());
  });
  private fitting = 0;

  constructor(host: ReactiveControllerHost) {
    this.host = host;
    host.addController(this);
  }

  hostConnected() {
    window.visualViewport?.addEventListener("resize", this.redraw);
  }

  hostDisconnected() {
    window.visualViewport?.removeEventListener("resize", this.redraw);
    this.reset();
  }

  /** Shut, with no order to hold, as for another session's chat. */
  reset() {
    this.shown = [];
    this.set(false);
  }

  private readonly redraw = () => this.host.requestUpdate();

  private set(open: boolean) {
    if (open === this.open) return;

    this.open = open;

    const change = open ? "addEventListener" : "removeEventListener";

    window[change]("keydown", this.onKey, true);
    window[change]("pointerdown", this.onPress, true);
    this.resizing.disconnect();

    const line = this.element.value;

    if (open && line !== undefined) {
      const root = line.getRootNode();

      // The chat and everything in it: any of them can move the line
      if (root instanceof ShadowRoot)
        for (const each of [root.host, ...root.children])
          this.resizing.observe(each);

      // At once too: the observer's own pass waits for a frame
      this.fit();
    }

    this.host.requestUpdate();
  }

  /** Lets the open cards reach the top of the chat, and no further. */
  private fit() {
    const line = this.element.value;
    const stack = line?.querySelector(".stack");
    const root = line?.getRootNode();

    if (
      line === undefined ||
      !(stack instanceof HTMLElement) ||
      !(root instanceof ShadowRoot)
    )
      return;

    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize,
    );

    // Less the open panel's own padding and borders around the cards
    const room =
      line.getBoundingClientRect().top -
      root.host.getBoundingClientRect().top -
      2.25 * rem;

    stack.style.maxHeight = `${Math.max(0, room)}px`;
  }

  private heading() {
    return this.element.value
      ?.querySelector("gw-expansion")
      ?.shadowRoot?.querySelector("summary");
  }

  private readonly onPress = (event: Event) => {
    const line = this.element.value;

    if (line === undefined || event.composedPath().includes(line)) return;

    const held = line.matches(":focus-within");

    this.set(false);

    // A press on nothing takes focus from the cards: it goes back to the
    // heading, once the press has moved it
    if (held)
      window.addEventListener(
        "mouseup",
        () => {
          if (tookFocusFrom(line))
            this.heading()?.focus({ preventScroll: true });
        },
        { capture: true, once: true },
      );
  };

  private readonly onKey = (event: Event) => {
    const line = this.element.value;

    if (!(event instanceof KeyboardEvent) || event.key !== "Escape") return;

    // A card's open menu takes its own Escape
    if (line === undefined || line.querySelector("[data-menu-open]") !== null)
      return;

    // Before the box, where Escape clears the draft or stops the turn
    event.preventDefault();
    event.stopPropagation();

    if (line.matches(":focus-within")) this.heading()?.focus();

    this.set(false);
  };

  private readonly onToggle = (event: Event) => {
    const row = event.currentTarget;

    if (event.target !== row || !(row instanceof GwExpansion)) return;

    event.stopPropagation();
    this.set(row.open);
  };

  /**
   * `agents` are the running ones, and `permission` is whether a permission
   * card shows in the chat, which says it for the line while a phone's
   * keyboard is up.
   */
  view(
    agents: ReadonlyArray<{ readonly card: Card; readonly at: number }>,
    view: AgentsView,
    permission: boolean,
  ) {
    const sorted = lineOrder(agents);
    const [first] = sorted;

    if (agents.length < 2) this.set(false);

    if (first === undefined) return nothing;

    const used =
      this.open &&
      this.element.value?.matches(":hover, :focus-within") === true;

    const cards = used ? lineOrder(agents, this.shown) : sorted;

    this.shown = cards.map((card) => card.id);

    const summary = summaryOf(sorted);
    const visual = window.visualViewport;

    const hidden =
      permission &&
      visual !== null &&
      window.matchMedia("(hover: none) and (pointer: coarse)").matches &&
      keyboardUp(window.screen.height, visual);

    return html`<div
      class="running"
      data-running=${cards.length}
      ?hidden=${hidden}
      ${ref(this.element)}
      @pointerleave=${this.redraw}
      @focusout=${this.redraw}
    >
      ${
        cards.length === 1
          ? cardList(nothing, cards, view, true)
          : html`<gw-expansion
              heading=${`${cards.length} running · ${first.title}`}
              description=${first.doing}
              .open=${live(this.open)}
              @toggle=${this.onToggle}
            >
              ${
                summary.asking > 0
                  ? html`<gw-chip slot="actions" size="xs" tone="danger"
                      >${summary.asking > 1 ? `permission ×${summary.asking}` : "permission"}</gw-chip
                    >`
                  : nothing
              }
              <div class="stack">${cardList(nothing, cards, view, true)}</div>
            </gw-expansion>`
      }
    </div>`;
  }
}

export const lineStyles = css`
  .running {
    flex: none;
    box-sizing: border-box;
    width: 100%;
    max-width: var(--reading);
    margin-inline: auto;
    padding: 0 var(--gw-space-3, 0.75rem) var(--gw-space-1, 0.25rem);
  }

  .running[hidden] {
    display: none;
  }

  .running .agents {
    margin: 0;
  }

  /* The line keeps its closed height, open or not, and the panel grows up
     from it over the chat and the permission cards */
  .running:has(> gw-expansion) {
    position: relative;
    z-index: 3;
    height: calc(
      3.75rem + 2 * var(--gw-border-width, 1px) + var(--gw-space-1, 0.25rem)
    );
  }

  .running gw-expansion {
    /* Above what its two lines of words need, so the height is this */
    --gw-expansion-summary-height: 3.75rem;
    position: absolute;
    inset-inline: var(--gw-space-3, 0.75rem);
    inset-block-end: var(--gw-space-1, 0.25rem);
  }

  .running gw-expansion::part(details) {
    display: flex;
    flex-direction: column-reverse;
  }

  .running gw-expansion[open]::part(details) {
    box-shadow: var(--gw-shadow-l, 0 0.5rem 2rem rgb(0 0 0 / 25%));
  }

  /* Turned with it: the heading's corners, the rule under the cards and the
     chip, which sits over the heading */
  .running gw-expansion[open]::part(summary) {
    border-radius: 0 0
      calc(var(--gw-radius-panel, 1rem) - var(--gw-border-width, 1px))
      calc(var(--gw-radius-panel, 1rem) - var(--gw-border-width, 1px));
  }

  .running gw-expansion::part(content) {
    border-block-start: none;
    border-block-end: var(--gw-border-width, 1px) solid
      var(--gw-color-border-quiet, GrayText);
  }

  .running gw-expansion::part(actions) {
    inset-block: auto var(--gw-border-width, 1px);
  }

  .running gw-expansion::part(heading),
  .running gw-expansion::part(description) {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    /* As wide as the summary leaves, and no wider for its words */
    width: 0;
    min-width: 100%;
  }

  /* The summary's text column has to be let narrower than its words */
  .running gw-expansion::part(summary) {
    min-width: 0;
  }

  .running .stack {
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  /* In the line a card is its name, chip and one line of what it does */
  .running .agent {
    --gw-card-gap: 0;
  }

  .running .agent::part(description) {
    display: none;
  }

  .running .agent::part(heading) {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .running .agent .doing {
    -webkit-line-clamp: 1;
  }
`;
