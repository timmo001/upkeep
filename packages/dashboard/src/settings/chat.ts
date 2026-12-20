/**
 * The Settings sheet's Chat section, `<upkeep-chat-settings>`: how much of an
 * assistant turn's work the chat shows, Hidden, Collapsed or Expanded, kept
 * on this device only. It reads and writes `chat/display.ts`, which the chat
 * is watching, so a change shows in the open chat at once.
 */
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-setting-row.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { css, html, LitElement } from "lit";
import { sheetStyles } from "../search/sheet.ts";
import {
  type Display,
  displays,
  readDisplay,
  watchDisplay,
  writeDisplay,
} from "../chat/display.ts";

const options: ReadonlyArray<{ value: Display; label: string }> = [
  { value: "hidden", label: "Hidden" },
  { value: "collapsed", label: "Collapsed" },
  { value: "expanded", label: "Expanded" },
];

const isDisplay = (value: string): value is Display =>
  displays.some((each) => each === value);

export class ChatSettings extends LitElement {
  static override readonly properties = {
    display: { state: true },
  };

  static override readonly styles = [
    sheetStyles,
    css`
      :host {
        padding: 0;
      }

      section {
        display: grid;
        gap: var(--gw-space-3);
        padding: var(--gw-space-4);
        background: var(--gw-color-surface-raised);
        border: 1px solid var(--gw-color-border-normal);
        border-radius: var(--gw-radius-panel);
      }
    `,
  ];

  declare private display: Display;

  private stop: (() => void) | undefined;

  constructor() {
    super();
    this.display = readDisplay();
  }

  override connectedCallback() {
    super.connectedCallback();
    this.display = readDisplay();
    this.stop = watchDisplay(() => {
      this.display = readDisplay();
    });
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.stop?.();
    this.stop = undefined;
  }

  private readonly onChange = (event: Event) => {
    const field = event.currentTarget;

    if (field instanceof GwSegmented && isDisplay(field.value))
      writeDisplay(field.value);
  };

  override render() {
    return html`<section data-section="chat">
      <h3>Chat</h3>
      <gw-setting-row
        heading="Thinking and tools"
        description="How much of an assistant's work the chat shows. Hidden keeps only the Worked for row, Collapsed folds each call behind it once a turn is done, Expanded opens them all. A turn still at work shows its calls unless Hidden. Kept on this device."
      >
        <gw-segmented
          label="Thinking and tools"
          data-display
          .options=${options}
          .value=${this.display}
          @change=${this.onChange}
        ></gw-segmented>
      </gw-setting-row>
    </section>`;
  }
}

if (customElements.get("upkeep-chat-settings") === undefined)
  customElements.define("upkeep-chat-settings", ChatSettings);
