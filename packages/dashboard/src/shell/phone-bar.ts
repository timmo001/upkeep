/**
 * The phone's way to the columns, `<upkeep-phone-bar>`: a row of Groundwork
 * buttons just above the composer for the places that are sheets at this
 * width: Needs you (with how many, and danger when a permission is asking),
 * Agents, and Activity. Where a column is docked beside the chat there is
 * nothing to open, so the bar is not drawn there.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import { css, html, LitElement, nothing } from "lit";
import { phBell, phClockCounterClockwise, phRobot } from "../icons.ts";
import { openContext } from "./contexts.ts";
import { heldContext } from "./held.ts";

export class PhoneBar extends LitElement {
  static override readonly styles = css`
    :host {
      display: block;
      flex: none;
      min-width: 0;
    }

    .bar {
      display: flex;
      flex-wrap: wrap;
      gap: var(--gw-space-2, 0.5rem);
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem) 0;
    }
  `;

  private readonly open = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
  });

  private readonly held = new ContextConsumer(this, {
    context: heldContext,
    subscribe: true,
  });

  override render() {
    const open = this.open.value;

    if (open === undefined || open.drawers.length === 0) return nothing;

    const items = this.held.value?.items ?? [];
    const asking = items.filter((item) => item.kind === "permission").length;

    const showing = (side: "left" | "right") =>
      open.sheet === undefined && open.drawer === side;

    return html`<div class="bar" role="group" aria-label="Open">
      ${
        open.drawers.includes("right")
          ? html`<gw-button
              size="small"
              data-phone="needs"
              appearance=${asking > 0 ? "accent" : "filled"}
              variant=${asking > 0 ? "danger" : "neutral"}
              icon=${phBell}
              toggle
              ?pressed=${showing("right")}
              @click=${() => open.toggle("right")}
              >${asking > 0 ? `${asking} asking · ` : ""}${items.length} need
              you</gw-button
            >`
          : nothing
      }
      ${
        open.drawers.includes("left")
          ? html`<gw-button
              size="small"
              data-phone="agents"
              appearance="outlined"
              variant="neutral"
              icon=${phRobot}
              toggle
              ?pressed=${showing("left")}
              @click=${() => open.toggle("left")}
              >Agents</gw-button
            >`
          : nothing
      }
      <gw-button
        size="small"
        data-phone="activity"
        appearance="outlined"
        variant="neutral"
        icon=${phClockCounterClockwise}
        toggle
        ?pressed=${open.sheet === "activity"}
        @click=${() =>
          open.sheet === "activity" ? open.close() : open.open("activity")}
        >Activity</gw-button
      >
    </div>`;
  }
}

customElements.define("upkeep-phone-bar", PhoneBar);
