/**
 * Asks which machine's Herdr window a session opens in, when more than one
 * desktop is connected, in Groundwork's dialog: each desktop that can show it,
 * the one picked last first. `ask` resolves with the machine picked, or
 * undefined for Cancel, Esc, the backdrop or another ask.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-option-list.ts";
import { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import type {
  GwOptionList,
  OptionItem,
} from "@timmo001/groundwork-ui/gw-option-list.ts";
import { html, LitElement } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { phTerminalWindow } from "../icons.ts";
import { machineLabel, type Names } from "./moves.ts";

export interface Request {
  readonly title: string;
  /** The desktops to choose from, in the order to list them. */
  readonly desktops: ReadonlyArray<string>;
  /** The names machines are called by, for those that have one. */
  readonly names: Names;
}

export const optionsOf = (request: Request): ReadonlyArray<OptionItem> =>
  request.desktops.map((machine) => ({
    value: machine,
    label: machineLabel(request.names, machine),
    icon: phTerminalWindow,
  }));

export class FocusDialog extends LitElement {
  static override readonly properties = {
    asking: { state: true },
  };

  declare private asking: Request | undefined;

  private readonly dialog = createRef<GwDialog>();
  private readonly list = createRef<GwOptionList>();
  private answer: ((machine: string | undefined) => void) | undefined;

  constructor() {
    super();
    this.asking = undefined;
  }

  /** Opens the dialog for what's asked; resolves with the machine picked. */
  async ask(request: Request) {
    this.answer?.(undefined);
    this.asking = request;
    await this.updateComplete;

    return new Promise<string | undefined>((resolve) => {
      this.answer = resolve;
      this.dialog.value?.show();
      void this.dialog.value?.updateComplete.then(() =>
        this.list.value?.reset(),
      );
    });
  }

  private readonly onClose = (event: Event) => {
    // Its close is its own, not the column's around it
    event.stopPropagation();

    const answer = this.answer;
    const picked = this.dialog.value?.returnValue ?? "";

    this.answer = undefined;
    answer?.(picked === "" ? undefined : picked);
  };

  private readonly onPick = (event: CustomEvent<{ value: string }>) => {
    this.dialog.value?.close(event.detail.value);
  };

  override render() {
    const asking = this.asking;

    return html`<gw-dialog
      heading="Bring to front"
      ${ref(this.dialog)}
      @close=${this.onClose}
    >
      <p>Which desktop should <strong>${asking?.title}</strong> open on?</p>
      <gw-option-list
        label="Desktops"
        .options=${asking === undefined ? [] : optionsOf(asking)}
        ${ref(this.list)}
        @pick=${this.onPick}
      ></gw-option-list>
      <gw-button slot="actions" appearance="plain" variant="neutral" value=""
        >Cancel</gw-button
      >
    </gw-dialog>`;
  }
}

customElements.define("upkeep-focus-dialog", FocusDialog);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-focus-dialog": FocusDialog;
  }
}
