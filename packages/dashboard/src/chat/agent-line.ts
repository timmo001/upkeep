/**
 * The line above the message box while agents the chat's session started run:
 * how many, the first one's name and what it does, on a `gw-expansion` that
 * opens to their cards, the same cards the transcript draws. One agent is just
 * its card. Escape or a press outside closes it, and while the pointer or
 * focus is in the open line its rows stay where they are.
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
      this.resizing.observe(line);

      const frame = this.frame(line);

      if (frame !== null) this.resizing.observe(frame);

      // At once too: the observer's own pass waits for a frame
      this.fit();
    }

    this.host.requestUpdate();
  }

  /** The thread's box, which the open cards take their room from. */
  private frame(line: HTMLElement) {
    const found = line.parentNode?.querySelector(".frame");

    return found instanceof HTMLElement ? found : null;
  }

  /**
   * Keeps the open cards to the room there is, so a permission card or a long
   * message in the box leaves a few lines of the thread over them.
   */
  private fit() {
    const line = this.element.value;
    const stack = line?.querySelector(".stack");

    if (line === undefined || !(stack instanceof HTMLElement)) return;

    const frame = this.frame(line);
    const root = line.getRootNode();

    if (frame === null || !(root instanceof ShadowRoot)) return;

    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize,
    );

    // The same whatever the cards take now: what one gives up the other has,
    // less what already reaches past the chat's foot
    const room =
      frame.clientHeight +
      line.offsetHeight -
      (root.host.scrollHeight - root.host.clientHeight);

    // What the cards can take before the box is pushed: the room less the
    // closed line and the open panel's padding
    const spare = room - 7 * rem;

    // Some thread stays over them, until that leaves the cards too little
    const most = Math.max(
      spare - 6 * rem,
      Math.min(6 * rem, Math.max(0, spare)),
    );

    stack.style.maxHeight = `min(34rem, 45dvh, ${most}px)`;
  }

  private readonly onPress = (event: Event) => {
    const line = this.element.value;

    if (line !== undefined && !event.composedPath().includes(line))
      this.set(false);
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

    if (line.matches(":focus-within"))
      line
        .querySelector("gw-expansion")
        ?.shadowRoot?.querySelector("summary")
        ?.focus();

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

  .running gw-expansion {
    --gw-expansion-summary-height: 3rem;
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
    max-height: min(34rem, 45dvh);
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
