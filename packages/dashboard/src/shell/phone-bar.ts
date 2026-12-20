/**
 * The phone's way to the columns, `<upkeep-phone-bar>`: a row of Groundwork
 * buttons just above the composer for the places that are sheets at this
 * width: Needs you (with how many, and danger when a permission is asking),
 * Agents, with how many are running. Activity is reached from the Needs-you column's Activity card, so
 * it has no button here. Where the coordinators' column is docked beside the
 * chat, the header's buttons reach the columns and the bar is not drawn.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import { css, html, LitElement, nothing } from "lit";
import { phBell, phRobot } from "../icons.ts";
import { openContext, runningContext } from "./contexts.ts";
import { handoverContext, heldContext, needCount } from "./held.ts";

export class PhoneBar extends LitElement {
  static override readonly styles = css`
    :host {
      display: block;
      flex: none;
      min-width: 0;
    }

    .bar {
      display: flex;
      flex-wrap: nowrap;
      overflow-x: auto;
      gap: var(--gw-space-2, 0.5rem);
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem) 0;
    }

    gw-button {
      flex: none;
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

  private readonly handovers = new ContextConsumer(this, {
    context: handoverContext,
    subscribe: true,
  });

  private readonly running = new ContextConsumer(this, {
    context: runningContext,
    subscribe: true,
  });

  override render() {
    const open = this.open.value;

    if (open === undefined || !open.drawers.includes("left")) return nothing;

    const items = this.held.value?.items ?? [];
    const asking = items.filter((item) => item.kind === "permission").length;
    const needing = needCount(items, this.handovers.value ?? 0);
    const running = this.running.value ?? 0;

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
              >${asking > 0 ? `${asking} asking · ` : ""}${needing} need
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
              >Agents${running > 0 ? ` · ${running} running` : ""}</gw-button
            >`
          : nothing
      }
    </div>`;
  }
}

customElements.define("upkeep-phone-bar", PhoneBar);
