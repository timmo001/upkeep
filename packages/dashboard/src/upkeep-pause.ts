/**
 * `upkeep-pause`: a job's Pause button, which asks why in a popover before
 * pausing it. Left empty, the reason is "User request", as the CLI gives.
 */
import "@timmo001/groundwork-ui/define/gw-input.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { Domain } from "@upkeep/api";
import { css, html, LitElement } from "lit";
import { ref } from "lit/directives/ref.js";
import { registry } from "./AtomController.ts";
import { phPause } from "./icons.ts";
import { pauseJob } from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";

export class UpkeepPause extends LitElement {
  static override properties = {
    job: {},
    name: {},
    size: {},
  };

  static override styles = css`
    :host {
      display: inline-flex;
    }
  `;

  /** The job's ID. */
  declare job: string;

  /** The job's name, for the popover's heading. */
  declare name: string;

  /** The button's size. */
  declare size: "xs" | "small" | "medium";

  #popover: GwPopover | undefined;

  #reason: GwInput | undefined;

  constructor() {
    super();
    this.job = "";
    this.name = "";
    this.size = "medium";
  }

  /** Pause it for the reason typed, or for a user request, as the popover closed with Pause. */
  #paused() {
    if (this.#popover?.returnValue !== "pause") return;

    const reason = this.#reason?.value.trim() ?? "";

    registry.set(pauseJob, {
      job: this.job,
      reason: reason === "" ? Domain.userRequest : reason,
    });
  }

  override render() {
    return html`<gw-button
        size=${this.size}
        appearance="outlined"
        variant="neutral"
        icon=${phPause}
        title="Stop queueing it until it's resumed"
        @click=${(event: Event) => {
          if (this.#reason !== undefined) this.#reason.value = "";

          this.#popover?.show(
            event.currentTarget instanceof Element
              ? event.currentTarget
              : undefined,
          );
        }}
        >Pause</gw-button
      >
      <gw-popover
        heading=${`Pause ${this.name}`}
        ${ref((element) => {
          this.#popover = element instanceof GwPopover ? element : undefined;
        })}
        @close=${() => this.#paused()}
      >
        <gw-input
          label="Reason"
          placeholder=${Domain.userRequest}
          hint=${`Shows on the job until it's resumed. Left empty, it's ${Domain.userRequest}.`}
          autofocus
          ${ref((element) => {
            this.#reason = element instanceof GwInput ? element : undefined;
          })}
        ></gw-input>
        <gw-button slot="actions" size="small" value="pause" icon=${phPause}
          >Pause</gw-button
        >
      </gw-popover>`;
  }
}

customElements.define("upkeep-pause", UpkeepPause);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-pause": UpkeepPause;
  }
}
