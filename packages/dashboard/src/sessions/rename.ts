/**
 * Asks for a session's new title, in Groundwork's dialog: its title in a field,
 * focused and selected, Enter or Save to rename and Cancel, Esc or the backdrop
 * to leave it. Save is off while the title is empty or the one it has.
 * `ask` resolves with the new title, trimmed, or undefined when it wasn't
 * renamed. The left column's menu and the chat header's menu share it.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import type { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import { html, LitElement } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { renamedTo } from "./title.ts";

export class RenameDialog extends LitElement {
  static override readonly properties = {
    current: { state: true },
    draft: { state: true },
  };

  declare private current: string;
  declare private draft: string;

  private readonly dialog = createRef<GwDialog>();
  private readonly field = createRef<GwInput>();
  private answer: ((title: string | undefined) => void) | undefined;

  constructor() {
    super();
    this.current = "";
    this.draft = "";
  }

  /** Opens the dialog on a session's title; resolves with the new one. */
  async ask(title: string) {
    this.answer?.(undefined);
    this.current = title;
    this.draft = title;
    await this.updateComplete;

    return new Promise<string | undefined>((resolve) => {
      this.answer = resolve;
      this.dialog.value?.show();
      void this.dialog.value?.updateComplete.then(async () => {
        await this.field.value?.updateComplete;
        this.field.value?.focus();
        this.field.value?.querySelector("input")?.select();
      });
    });
  }

  private readonly onClose = (event: Event) => {
    // Its close is its own, not the column's around it
    event.stopPropagation();

    const answer = this.answer;
    const saved = this.dialog.value?.returnValue === "save";

    this.answer = undefined;
    answer?.(saved ? renamedTo(this.draft, this.current) : undefined);
  };

  private readonly onInput = (event: Event) => {
    this.draft =
      event.currentTarget instanceof HTMLElement &&
      "value" in event.currentTarget
        ? String(event.currentTarget.value)
        : "";
  };

  private readonly onKeydown = (event: KeyboardEvent) => {
    if (
      event.key === "Enter" &&
      !event.isComposing &&
      renamedTo(this.draft, this.current) !== undefined
    )
      this.dialog.value?.close("save");
  };

  override render() {
    return html`<gw-dialog
      heading="Rename session"
      ${ref(this.dialog)}
      @close=${this.onClose}
    >
      <gw-input
        label="Title"
        data-rename-title
        .value=${this.draft}
        ${ref(this.field)}
        @input=${this.onInput}
        @keydown=${this.onKeydown}
      ></gw-input>
      <gw-button slot="actions" appearance="plain" variant="neutral" value=""
        >Cancel</gw-button
      >
      <gw-button
        slot="actions"
        value="save"
        data-rename-save
        ?disabled=${renamedTo(this.draft, this.current) === undefined}
        >Save</gw-button
      >
    </gw-dialog>`;
  }
}

customElements.define("upkeep-rename-dialog", RenameDialog);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-rename-dialog": RenameDialog;
  }
}
