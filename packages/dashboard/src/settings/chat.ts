/**
 * The Settings sheet's Chat section, `<upkeep-chat-settings>`: how much of an
 * assistant turn's work the chat shows, Hidden, Collapsed or Expanded, and
 * whether a reply is streamed as it is written, each kept on this device
 * only. It reads and writes `chat/display.ts` and `chat/streaming.ts`, which
 * the chat is watching, so a change shows in the open chat at once.
 */
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-setting-row.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { GwSwitch } from "@timmo001/groundwork-ui/gw-checkbox.ts";
import { css, html, LitElement } from "lit";
import { sheetStyles } from "../search/sheet.ts";
import {
  type Display,
  displays,
  readDisplay,
  watchDisplay,
  writeDisplay,
} from "../chat/display.ts";
import {
  readStreaming,
  watchStreaming,
  writeStreaming,
} from "../chat/streaming.ts";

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
    streaming: { state: true },
  };

  static override readonly styles = [
    sheetStyles,
    css`
      :host {
        padding: 0;
      }

      section {
        display: grid;
        /* Or a row wider than the sheet widens the column, and its segmented
           control lists nothing in More */
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-3);
      }
    `,
  ];

  declare private display: Display;

  declare private streaming: boolean;

  private stop: (() => void) | undefined;

  private stopStreaming: (() => void) | undefined;

  constructor() {
    super();
    this.display = readDisplay();
    this.streaming = readStreaming();
  }

  override connectedCallback() {
    super.connectedCallback();
    this.display = readDisplay();
    this.streaming = readStreaming();
    this.stop = watchDisplay(() => {
      this.display = readDisplay();
    });
    this.stopStreaming = watchStreaming(() => {
      this.streaming = readStreaming();
    });
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.stop?.();
    this.stop = undefined;
    this.stopStreaming?.();
    this.stopStreaming = undefined;
  }

  private readonly onChange = (event: Event) => {
    const field = event.currentTarget;

    if (field instanceof GwSegmented && isDisplay(field.value))
      writeDisplay(field.value);
  };

  private readonly onStream = (event: Event) => {
    if (event.currentTarget instanceof GwSwitch)
      writeStreaming(event.currentTarget.checked);
  };

  override render() {
    return html`<section data-section="chat">
      <gw-setting-row
        heading="Thinking and tools"
        data-find="chat-display"
        description="How much of an assistant's work the chat shows. Hidden keeps only the Worked for row, Collapsed folds each call behind it once a turn is done, Expanded opens them all. A turn still at work shows its calls unless Hidden. Kept on this device."
      >
        <gw-segmented
          label="Thinking and tools"
          data-display
          .options=${options}
          .value=${this.display}
          overflow
          @change=${this.onChange}
        ></gw-segmented>
      </gw-setting-row>
      <gw-setting-row
        heading="Stream replies live"
        data-find="chat-stream"
        description="Show a reply as it is written, instead of once it is complete. It asks the server for the text as it comes, so leave it off on a slow connection. Kept on this device."
      >
        <gw-switch
          label="Stream replies live"
          label-hidden
          data-stream
          .checked=${this.streaming}
          @change=${this.onStream}
        ></gw-switch>
      </gw-setting-row>
    </section>`;
  }
}

if (customElements.get("upkeep-chat-settings") === undefined)
  customElements.define("upkeep-chat-settings", ChatSettings);
