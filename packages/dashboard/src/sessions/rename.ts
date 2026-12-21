/**
 * Asks for a new name, in Groundwork's dialog: the current one in a field,
 * focused and selected, Enter or Save to rename and Cancel, Esc or the backdrop
 * to leave it. Save is off while the name is empty or the one it has. `ask`
 * resolves with the new name, trimmed, or undefined when it wasn't renamed. A
 * session's title is what it asks for unless told otherwise; the left column's
 * menu and the chat header's menu share it, and Settings asks it for a machine's
 * name, which can be emptied to go back to showing the id (that resolves "").
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import type { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import { html, LitElement } from "lit";
import { ifDefined } from "lit/directives/if-defined.js";
import { createRef, ref } from "lit/directives/ref.js";
import { renamedTo } from "./title.ts";

/** What the dialog says it is renaming. */
export interface Naming {
  readonly heading: string;
  readonly label: string;
  /** Shown in the empty field and under it. */
  readonly placeholder?: string;
  readonly hint?: string;
  /** Whether emptying the field is a rename too, which resolves "". */
  readonly clearable?: boolean;
}

const session: Naming = { heading: "Rename session", label: "Title" };

export class RenameDialog extends LitElement {
  static override readonly properties = {
    current: { state: true },
    draft: { state: true },
    naming: { state: true },
  };

  declare private current: string;
  declare private draft: string;
  declare private naming: Naming;

  private readonly dialog = createRef<GwDialog>();
  private readonly field = createRef<GwInput>();
  private answer: ((title: string | undefined) => void) | undefined;

  constructor() {
    super();
    this.current = "";
    this.draft = "";
    this.naming = session;
  }

  /** Opens the dialog on a name; resolves with the new one. */
  async ask(title: string, naming: Naming = session) {
    this.answer?.(undefined);
    this.current = title;
    this.draft = title;
    this.naming = naming;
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

  private saved() {
    return renamedTo(this.draft, this.current, this.naming.clearable);
  }

  private readonly onClose = (event: Event) => {
    // Its close is its own, not the column's around it
    event.stopPropagation();

    const answer = this.answer;
    const saved = this.dialog.value?.returnValue === "save";

    this.answer = undefined;
    answer?.(saved ? this.saved() : undefined);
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
      this.saved() !== undefined
    ) {
      // Closing hands focus back to the button that opened it, which would
      // take this Enter and ask again, answering the save with nothing
      event.preventDefault();
      event.stopPropagation();
      this.dialog.value?.close("save");
    }
  };

  override render() {
    return html`<gw-dialog
      heading=${this.naming.heading}
      ${ref(this.dialog)}
      @close=${this.onClose}
    >
      <gw-input
        label=${this.naming.label}
        placeholder=${ifDefined(this.naming.placeholder)}
        hint=${ifDefined(this.naming.hint)}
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
        ?disabled=${this.saved() === undefined}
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
