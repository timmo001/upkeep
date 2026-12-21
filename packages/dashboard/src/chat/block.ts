/**
 * `<upkeep-code-block>`: one labelled piece of a tool row, its Input, Output,
 * Error or Changes. Input, Output and Error are in Groundwork's code view
 * (`gw-code`); Changes is the dashboard's one diff (`<upkeep-diff>`). Long
 * text is clamped to a few lines with Show more, so one tool
 * call never pushes the conversation off the screen. Each view loads the
 * first time a block needs it, so neither is part of the page's first load.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import { css, html, LitElement, nothing } from "lit";
import { phCaretDown, phCaretUp } from "../icons.ts";

const clampLines = 8;
const clampChars = 600;

export class CodeBlock extends LitElement {
  static override readonly properties = {
    label: {},
    content: {},
    diff: { type: Boolean },
    tone: { reflect: true },
    more: { type: Boolean, reflect: true },
  };

  static override readonly styles = css`
    :host {
      display: block;
      min-width: 0;
    }

    .label {
      margin: 0 0 var(--gw-space-1, 0.25rem);
      color: var(--gw-color-text-secondary, GrayText);
      font-size: var(--gw-font-size-xs, 0.75rem);
      font-weight: var(--gw-font-weight-strong, 600);
    }

    :host([tone="danger"]) .label {
      color: var(--gw-color-danger, GrayText);
    }

    gw-code {
      --gw-code-max-height: 10rem;
    }

    :host([more]) gw-code {
      --gw-code-max-height: 32rem;
    }

    .diff {
      max-height: 10rem;
      overflow: auto;
    }

    :host([more]) .diff {
      max-height: 32rem;
    }

    gw-button {
      margin-block-start: var(--gw-space-1, 0.25rem);
    }
  `;

  declare label: string;
  declare content: string;
  declare diff: boolean;
  declare tone: string;
  declare more: boolean;

  constructor() {
    super();
    this.label = "";
    this.content = "";
    this.diff = false;
    this.tone = "";
    this.more = false;
  }

  override willUpdate() {
    if (this.diff) void import("../diff/index.ts");
    else void import("@timmo001/groundwork-ui/define/gw-code.ts");
  }

  private get long() {
    return (
      this.content.length > clampChars ||
      this.content.split("\n").length > clampLines
    );
  }

  override render() {
    return html`<p class="label">${this.label}</p>
      ${
        this.diff
          ? html`<div class="diff">
              <upkeep-diff copy .patch=${this.content}></upkeep-diff>
            </div>`
          : html`<gw-code
              wrap
              label=${this.label}
              .content=${this.content}
              tools=${this.long ? "wrap copy" : "copy"}
            ></gw-code>`
      }
      ${
        this.long
          ? html`<gw-button
              size="small"
              appearance="outlined"
              variant="neutral"
              icon=${this.more ? phCaretUp : phCaretDown}
              data-more-toggle
              @click=${() => {
                this.more = !this.more;
              }}
              >${this.more ? "Show less" : "Show more"}</gw-button
            >`
          : nothing
      }`;
  }
}

if (customElements.get("upkeep-code-block") === undefined)
  customElements.define("upkeep-code-block", CodeBlock);
