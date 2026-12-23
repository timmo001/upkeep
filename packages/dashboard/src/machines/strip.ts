/**
 * `<upkeep-machine-strip>`: a red bar under the header while a machine is
 * stressed and the right column, with its Machines card, isn't showing. It
 * names the machine and what's short, and its button opens the popover.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-banner.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import type { Machine } from "@upkeep/api/machines/Schema";
import { css, html, LitElement } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { movingContext } from "../shell/moves.ts";
import "./popover.ts";
import type { MachinesPopover } from "./popover.ts";
import { nameOf, ordered, rowWords, standingOf } from "./view.ts";

const said = (stressed: ReadonlyArray<Machine>) => {
  const [first, ...rest] = stressed;

  if (first === undefined) return undefined;

  return rest.length === 0
    ? { who: `${nameOf(first)} is stressed`, what: rowWords(first) }
    : {
        who: `${stressed.length} machines are stressed`,
        what: stressed
          .map((each) => `${nameOf(each)}: ${rowWords(each)}`)
          .join(" · "),
      };
};

export class MachineStrip extends LitElement {
  static override readonly properties = {
    columnShowing: { attribute: false },
  };

  static override readonly styles = css`
    :host {
      display: block;
      min-width: 0;
      font-variant-numeric: tabular-nums;
    }
  `;

  /** Whether the right column is on screen, where the card says this already. */
  declare columnShowing: boolean;

  private readonly moving = new ContextConsumer(this, {
    context: movingContext,
    subscribe: true,
  });

  private readonly panel = createRef<MachinesPopover>();

  /** What it last said, kept while the bar closes. */
  private last: ReturnType<typeof said>;

  constructor() {
    super();
    this.columnShowing = true;
  }

  override render() {
    const now = said(
      ordered(this.moving.value?.machines ?? []).filter(
        (each) => standingOf(each) === "stressed",
      ),
    );

    this.last = now ?? this.last;

    return html`<gw-banner
        tone="danger"
        data-machine-strip
        ?open=${now !== undefined && !this.columnShowing}
      >
        <span><strong>${this.last?.who}</strong> ${this.last?.what}</span>
        <gw-button
          slot="actions"
          size="small"
          appearance="outlined"
          variant="neutral"
          data-open-machines
          @click=${(event: Event) => {
            if (event.currentTarget instanceof HTMLElement)
              this.panel.value?.show(event.currentTarget);
          }}
          >Machines</gw-button
        >
      </gw-banner>
      <upkeep-machines-popover ${ref(this.panel)}></upkeep-machines-popover>`;
  }
}

customElements.define("upkeep-machine-strip", MachineStrip);
