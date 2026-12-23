/**
 * `<upkeep-machines-card>`: the right column's Machines card, on every
 * coordinator. A line for each machine, the one short of memory first, and the
 * lines together are one button that opens the popover with the numbers.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-dot.ts";
import { css, html, LitElement, nothing } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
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
      gap: var(--gw-space-1, 0.25rem);
      min-width: 0;
      font-size: var(--gw-font-size-s, 0.875rem);
      text-align: start;
    }

    .row {
      display: flex;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      white-space: nowrap;
    }

    .name {
      flex: 1;
      min-width: 3rem;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .words {
      overflow: hidden;
      color: var(--gw-color-text-secondary);
      font-variant-numeric: tabular-nums;
      font-weight: normal;
      text-overflow: ellipsis;
    }

    [data-standing="stressed"] .words {
      color: var(--gw-color-danger);
    }

    [data-standing="off"] .name {
      color: var(--gw-color-text-secondary);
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

  private readonly panel = createRef<MachinesPopover>();

  override willUpdate() {
    this.hidden = (this.moving.value?.machines.length ?? 0) === 0;
  }

  override render() {
    const machines = ordered(this.moving.value?.machines ?? []);

    if (machines.length === 0) return nothing;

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
                <gw-dot tone=${toneOf(machine)}></gw-dot>
                <span class="name">${nameOf(machine)}</span>
                ${
                  standingOf(machine) === "stressed"
                    ? html`<span class="hidden">${stateWord(machine)}</span>`
                    : nothing
                }
                <span class="words">${rowWords(machine)}</span>
              </span>`,
          )}
        </gw-button>
      </gw-card>
      <upkeep-machines-popover ${ref(this.panel)}></upkeep-machines-popover>`;
  }
}

customElements.define("upkeep-machines-card", MachinesCard);
