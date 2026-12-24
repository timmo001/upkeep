/**
 * `<upkeep-machines-popover>`: the numbers behind the Machines card and the
 * stressed strip, each of which has its own and opens it with `show`. It reads
 * the page's feed of machines, so it moves as they report.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-dot.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import type { Machine } from "@upkeep/api/machines/Schema";
import { css, html, LitElement, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { createRef, ref } from "lit/directives/ref.js";
import { Clock } from "../live/support.ts";
import { webLink } from "../needs/view.ts";
import { openContext, waitingContext } from "../shell/contexts.ts";
import { movingContext } from "../shell/moves.ts";
import { meters, meterStyles } from "./meters.ts";
import {
  inUseNow,
  nameOf,
  ordered,
  reason,
  stateWord,
  toneOf,
  usageWords,
  waitingWords,
  workWords,
} from "./view.ts";

export class MachinesPopover extends LitElement {
  static override readonly styles = [
    meterStyles,
    css`
      gw-popover {
        --gw-popover-width: 24rem;
      }

      ul {
        display: grid;
        margin: 0;
        padding: 0;
        list-style: none;
        font-size: var(--gw-font-size-s, 0.875rem);
      }

      li {
        display: grid;
        gap: var(--gw-space-2, 0.5rem);
        padding-block: var(--gw-space-3, 0.75rem);
      }

      li + li {
        border-block-start: 1px solid var(--gw-color-border-quiet);
      }

      .who,
      .foot {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--gw-space-2, 0.5rem);
      }

      .who strong {
        color: var(--gw-color-text-strong);
      }

      .work {
        margin-inline-start: auto;
        color: var(--gw-color-text-secondary);
      }

      p {
        margin: 0;
      }

      [data-standing="stressed"] p {
        color: var(--gw-color-danger);
      }

      .waiting {
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s, 0.875rem);
      }

      .foot {
        justify-content: space-between;
        color: var(--gw-color-text-secondary);
        font-variant-numeric: tabular-nums;
      }
    `,
  ];

  private readonly moving = new ContextConsumer(this, {
    context: movingContext,
    subscribe: true,
  });

  private readonly waiting = new ContextConsumer(this, {
    context: waitingContext,
    subscribe: true,
  });

  private readonly open = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
  });

  private readonly panel = createRef<GwPopover>();

  constructor() {
    super();
    new Clock(this);
  }

  show(anchor: HTMLElement) {
    this.panel.value?.show(anchor);
  }

  private machine(machine: Machine) {
    const { load } = machine;
    const why = reason(machine, Date.now());

    const bridge = machine.connected
      ? webLink(machine.systemBridge)
      : undefined;

    return html`<li data-machine=${machine.id} data-standing=${load?.state}>
      <div class="who">
        <gw-dot tone=${toneOf(machine)}></gw-dot>
        <strong>${nameOf(machine)}</strong>
        <gw-chip size="small" tone=${toneOf(machine)} data-state
          >${stateWord(machine)}</gw-chip
        >
        ${
          inUseNow(machine)
            ? html`<gw-chip size="small" tone="neutral" data-in-use
                >In use</gw-chip
              >`
            : nothing
        }
        ${
          machine.connected
            ? html`<span class="work" data-work>${workWords(machine)}</span>`
            : nothing
        }
      </div>
      ${why === undefined ? nothing : html`<p data-reason>${why}</p>`}
      ${machine.connected && load !== undefined ? meters(load) : nothing}
      ${
        machine.connected && (load !== undefined || bridge !== undefined)
          ? html`<div class="foot">
              <span>
                ${
                  load === undefined
                    ? nothing
                    : `Load ${load.reading.loadAverage.toFixed(1)} / ${load.reading.threads} threads · ${usageWords(load.reading.memory)}`
                }
              </span>
              ${
                bridge === undefined
                  ? nothing
                  : html`<gw-button size="small" appearance="plain">
                      <a href=${bridge} target="_blank" rel="noopener"
                        >System Bridge ↗</a
                      >
                    </gw-button>`
              }
            </div>`
          : nothing
      }
    </li>`;
  }

  override render() {
    const waiting = waitingWords(this.waiting.value ?? 0);

    return html`<gw-popover
      heading="Machines"
      live
      data-machines-popover
      ${ref(this.panel)}
    >
      <ul>
        ${repeat(
          ordered(this.moving.value?.machines ?? []),
          (machine) => machine.id,
          (machine) => this.machine(machine),
        )}
      </ul>
      ${
        waiting === undefined
          ? nothing
          : html`<p class="waiting" data-waiting>${waiting}</p>`
      }
      <gw-button
        slot="actions"
        size="small"
        appearance="outlined"
        variant="neutral"
        value="settings"
        data-machines-settings
        @click=${() =>
          this.open.value?.open({
            area: "settings",
            params: { section: "machines" },
          })}
        >All machines in Settings</gw-button
      >
    </gw-popover>`;
  }
}

customElements.define("upkeep-machines-popover", MachinesPopover);
