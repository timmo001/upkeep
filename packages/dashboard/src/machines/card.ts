/**
 * `<upkeep-machines-card>`: the right column's Machines card, on every
 * coordinator. A line for each machine, the one short of memory first, and the
 * lines together are one button that opens the popover with the numbers. A
 * line says what holds its machine back, and under them it says how many
 * agents are waiting for one.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-dot.ts";
import { css, html, LitElement, nothing } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { waitingContext } from "../shell/contexts.ts";
import { movingContext } from "../shell/moves.ts";
import "./popover.ts";
import type { MachinesPopover } from "./popover.ts";
import {
  nameOf,
  ordered,
  rowWords,
  standingOf,
  stateWord,
  toneOf,
  waitingWords,
} from "./view.ts";

export class MachinesCard extends LitElement {
  static override readonly styles = css`
    :host([hidden]) {
      display: none;
    }

    gw-card {
      --gw-card-padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      --gw-card-gap: var(--gw-space-1, 0.25rem);
      --gw-card-shadow: none;
    }

    gw-card::part(heading) {
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    gw-card[data-stressed] {
      --gw-card-border-color: var(--gw-color-border-danger);
    }

    /* One button around the rows, as tall as they are */
    gw-button {
      display: block;
    }

    gw-button::part(button) {
      box-sizing: border-box;
      width: 100%;
      height: auto;
      padding: var(--gw-space-1, 0.25rem);
      border-radius: var(--gw-radius-m, 0.5rem);
    }

    gw-button::part(text) {
      display: grid;
      flex: 1;
      grid-template-columns: minmax(0, 1fr);
      gap: var(--gw-space-1, 0.25rem);
      min-width: 0;
      font-size: var(--gw-font-size-s, 0.875rem);
      line-height: 1.4;
      text-align: start;
    }

    .row {
      display: flex;
      align-items: flex-start;
      gap: var(--gw-space-2, 0.5rem);
      min-width: 0;
    }

    /* Keeps the dot by the first line when the words go under the name */
    .mark {
      display: flex;
      flex: none;
      align-items: center;
      block-size: 1lh;
    }

    .line {
      display: flex;
      flex: 1;
      flex-wrap: wrap;
      column-gap: var(--gw-space-2, 0.5rem);
      min-width: 0;
    }

    .name {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .words {
      min-width: 0;
      margin-inline-start: auto;
      color: var(--gw-color-text-secondary);
      font-variant-numeric: tabular-nums;
      font-weight: normal;
      text-align: end;
      white-space: normal;
    }

    [data-standing="stressed"] .words {
      color: var(--gw-color-danger);
    }

    [data-standing="off"] .name {
      color: var(--gw-color-text-secondary);
    }

    .waiting {
      margin: 0;
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .hidden {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }
  `;

  private readonly moving = new ContextConsumer(this, {
    context: movingContext,
    subscribe: true,
  });

  private readonly waiting = new ContextConsumer(this, {
    context: waitingContext,
    subscribe: true,
  });

  private readonly panel = createRef<MachinesPopover>();

  override willUpdate() {
    this.hidden = (this.moving.value?.machines.length ?? 0) === 0;
  }

  override render() {
    const machines = ordered(this.moving.value?.machines ?? []);

    if (machines.length === 0) return nothing;

    const waiting = waitingWords(this.waiting.value ?? 0);

    return html`<gw-card
        level="3"
        heading="Machines"
        data-machines-card
        ?data-stressed=${machines.some((each) => standingOf(each) === "stressed")}
      >
        <gw-button
          size="small"
          appearance="plain"
          variant="neutral"
          data-open-machines
          @click=${(event: Event) => {
            if (event.currentTarget instanceof HTMLElement)
              this.panel.value?.show(event.currentTarget);
          }}
        >
          ${repeat(
            machines,
            (machine) => machine.id,
            (machine) =>
              html`<span
                class="row"
                data-machine=${machine.id}
                data-standing=${standingOf(machine)}
              >
                <span class="mark"
                  ><gw-dot tone=${toneOf(machine)}></gw-dot
                ></span>
                <span class="line">
                  <span class="name">${nameOf(machine)}</span>
                  ${
                    standingOf(machine) === "stressed"
                      ? html`<span class="hidden">${stateWord(machine)}</span>`
                      : nothing
                  }
                  <span class="words">${rowWords(machine)}</span>
                </span>
              </span>`,
          )}
        </gw-button>
        ${
          waiting === undefined
            ? nothing
            : html`<p class="waiting" data-waiting>${waiting}</p>`
        }
      </gw-card>
      <upkeep-machines-popover ${ref(this.panel)}></upkeep-machines-popover>`;
  }
}

customElements.define("upkeep-machines-card", MachinesCard);
