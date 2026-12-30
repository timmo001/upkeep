/**
 * `<upkeep-review-note>`: the footer button of a review's answer that takes a
 * note, such as Request changes. It opens a popover with a multiline field
 * and one submit button for each way the answer can go (resume the builder,
 * start fresh; the first is the primary one), and says which with a `noted`
 * event carrying the choice and the note, so the sheet answers the item.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import type { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { LitElement, html } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { valueOf } from "../search/sheet.ts";

/** One way the answer can go. */
export interface NoteOption {
  readonly id: string;
  readonly label: string;
}

export interface Noted {
  readonly choice: string;
  readonly text: string;
}

export class ReviewNote extends LitElement {
  static override readonly properties = {
    label: {},
    options: { attribute: false },
    busy: { type: Boolean },
    disabled: { type: Boolean },
    text: { attribute: false },
  };

  declare label: string;
  declare options: ReadonlyArray<NoteOption>;
  declare busy: boolean;
  declare disabled: boolean;
  /** What's typed, kept by the sheet for its item so it outlasts a failed send. */
  declare text: string;

  private readonly panel = createRef<GwPopover>();

  constructor() {
    super();
    this.label = "";
    this.options = [];
    this.busy = false;
    this.disabled = false;
    this.text = "";
  }

  private readonly show = (event: Event) => {
    const anchor = event.currentTarget;

    this.panel.value?.show(anchor instanceof HTMLElement ? anchor : undefined);
  };

  private readonly closed = () => {
    const choice = this.panel.value?.returnValue ?? "";

    if (!this.options.some((option) => option.id === choice)) return;

    this.dispatchEvent(
      new CustomEvent<Noted>("noted", {
        detail: { choice, text: this.text.trim() },
        bubbles: true,
        composed: true,
      }),
    );
  };

  private draft(text: string) {
    this.text = text;
    this.dispatchEvent(new CustomEvent<string>("draft", { detail: text }));
  }

  /** The popover counts any edit as a change; only text that would be lost is one. Its own mark comes first. */
  private readonly marked = () => {
    const panel = this.panel.value;

    if (panel !== undefined) panel.dirty = this.text.trim() !== "";
  };

  /** Its Discard button, inside the popover's shadow, throws the note away. */
  private readonly discarded = (event: Event) => {
    const pressed = event
      .composedPath()
      .some(
        (each) =>
          each instanceof Element && each.part.contains("discard-confirm"),
      );

    if (pressed) this.draft("");
  };

  override render() {
    return html`<gw-button
        appearance="filled"
        variant="neutral"
        data-note
        ?loading=${this.busy}
        ?disabled=${this.disabled}
        @click=${this.show}
        >${this.label}</gw-button
      >
      <gw-popover
        heading=${this.label}
        ${ref(this.panel)}
        @close=${this.closed}
        @input=${this.marked}
        @change=${this.marked}
        @click=${this.discarded}
      >
        <gw-input
          multiline
          autofocus
          data-note-text
          label="Note"
          hint="What to change. It goes to the builder as you write it."
          .value=${this.text}
          @input=${(event: Event) => {
            this.draft(valueOf(event));
          }}
        ></gw-input>
        ${this.options.map(
          (option, at) =>
            html`<gw-button
              slot="actions"
              size="small"
              appearance=${at === 0 ? "accent" : "filled"}
              variant=${at === 0 ? "brand" : "neutral"}
              value=${option.id}
              data-choice=${option.id}
              >${option.label}</gw-button
            >`,
        )}
      </gw-popover>`;
  }
}

if (customElements.get("upkeep-review-note") === undefined)
  customElements.define("upkeep-review-note", ReviewNote);
