/**
 * The chat's display settings dialog, opened from the rail: whether thinking
 * and tools open while they work, how long a finished one stays open and how
 * slowly it closes. Every control changes the one settings atom at once; the
 * atom saves to the server and the server tells every other page.
 */
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-range.ts";
import { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import { Domain } from "@upkeep/api";
import { css, html, LitElement } from "lit";
import { ref } from "lit/directives/ref.js";
import { AtomController } from "./AtomController.ts";
import {
  chatSettings,
  changeChatSettings,
  followChatSettings,
} from "./chat-settings.ts";

/** Pass on a switch's new state. */
const toggled = (event: Event, then: (on: boolean) => void) => {
  if (event.target instanceof HTMLInputElement) then(event.target.checked);
};

/** Pass on a slider's new value. */
const slid = (event: Event, then: (value: number) => void) => {
  if (event.target instanceof HTMLInputElement)
    then(event.target.valueAsNumber);
};

export class UpkeepChatSettings extends LitElement {
  static override styles = css`
    .fields {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-4);
    }

    .group {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-3);
    }
  `;

  readonly #settings = new AtomController(this, () => chatSettings);

  #dialog: GwDialog | undefined;

  /** Open the dialog. */
  show() {
    followChatSettings();
    this.#dialog?.show();
  }

  override render() {
    const settings = this.#settings.value;

    return html`<gw-dialog
      heading="Chat settings"
      ${ref((element) => {
        this.#dialog = element instanceof GwDialog ? element : undefined;
      })}
    >
      <div class="fields">
        <div class="group">
          <gw-switch
            label="Open thinking while it streams"
            ?checked=${settings.openThinking}
            @change=${(event: Event) =>
              toggled(event, (openThinking) =>
                changeChatSettings({ openThinking }),
              )}
          ></gw-switch>
          <gw-switch
            label="Open tools while they run"
            ?checked=${settings.openTools}
            @change=${(event: Event) =>
              toggled(event, (openTools) => changeChatSettings({ openTools }))}
          ></gw-switch>
        </div>
        <div class="group">
          <gw-range
            label="Keep finished items open for"
            hint="How long thinking and tools stay open once done."
            unit="s"
            readout
            min="0"
            max=${Domain.maxChatHoldSeconds}
            step="1"
            .value=${settings.holdSeconds}
            @input=${(event: Event) =>
              slid(event, (holdSeconds) => changeChatSettings({ holdSeconds }))}
          ></gw-range>
          <gw-range
            label="Close slowly over"
            hint="How long a finished item takes to fold away."
            unit="ms"
            readout
            min="0"
            max=${Domain.maxChatCloseMs}
            step="100"
            .value=${settings.closeMs}
            @input=${(event: Event) =>
              slid(event, (closeMs) => changeChatSettings({ closeMs }))}
          ></gw-range>
        </div>
      </div>
    </gw-dialog>`;
  }
}

customElements.define("upkeep-chat-settings", UpkeepChatSettings);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-chat-settings": UpkeepChatSettings;
  }
}
