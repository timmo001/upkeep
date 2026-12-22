/**
 * Asks which coordinator a share from another app goes to, in Groundwork's
 * dialog, with General picked to start with and one press on a row enough.
 * `ask` resolves with the coordinator picked, or undefined for Cancel, Esc,
 * the backdrop or another share.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-option-list.ts";
import { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import type {
  GwOptionList,
  OptionItem,
} from "@timmo001/groundwork-ui/gw-option-list.ts";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import { css, html, LitElement } from "lit";
import { createRef, ref } from "lit/directives/ref.js";

interface Asking {
  readonly text: string;
  /** In the order to list them, the first one picked. */
  readonly coordinators: ReadonlyArray<Coordinator>;
}

const optionOf = (coordinator: Coordinator): OptionItem => ({
  value: coordinator.id,
  label: coordinator.name,
  description: coordinator.description.split("\n", 1)[0]?.trim() ?? "",
});

export class ShareDialog extends LitElement {
  static override readonly properties = {
    asking: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: contents;
    }

    p {
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 3;
      margin: 0 0 var(--gw-space-2, 0.5rem);
      overflow: hidden;
      overflow-wrap: anywhere;
      white-space: pre-wrap;
    }

    gw-option-list {
      --gw-option-list-height: min(24rem, 50dvh);
    }
  `;

  declare private asking: Asking | undefined;

  private readonly dialog = createRef<GwDialog>();
  private readonly list = createRef<GwOptionList>();
  private answer: ((picked: Coordinator | undefined) => void) | undefined;

  constructor() {
    super();
    this.asking = undefined;
  }

  async ask(text: string, coordinators: ReadonlyArray<Coordinator>) {
    this.answer?.(undefined);
    this.asking = { text, coordinators };
    await this.updateComplete;

    return new Promise<Coordinator | undefined>((resolve) => {
      this.answer = resolve;
      this.dialog.value?.show();
      void this.dialog.value?.updateComplete.then(() =>
        this.list.value?.reset(),
      );
    });
  }

  private readonly onClose = (event: Event) => {
    // Its close is its own, not anything's around it
    event.stopPropagation();

    const answer = this.answer;
    const picked = this.dialog.value?.returnValue;

    this.answer = undefined;
    answer?.(this.asking?.coordinators.find((each) => each.id === picked));
  };

  private readonly onPick = (event: CustomEvent<{ value: string }>) => {
    this.dialog.value?.close(event.detail.value);
  };

  override render() {
    const coordinators = this.asking?.coordinators ?? [];

    return html`<gw-dialog
      heading="Share to a coordinator"
      ${ref(this.dialog)}
      @close=${this.onClose}
    >
      <p>${this.asking?.text}</p>
      <gw-option-list
        label="Coordinators"
        search
        .value=${coordinators[0]?.id}
        .options=${coordinators.map(optionOf)}
        ${ref(this.list)}
        @pick=${this.onPick}
      ></gw-option-list>
      <gw-button slot="actions" appearance="plain" variant="neutral" value=""
        >Cancel</gw-button
      >
    </gw-dialog>`;
  }
}

customElements.define("upkeep-share-dialog", ShareDialog);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-share-dialog": ShareDialog;
  }
}
