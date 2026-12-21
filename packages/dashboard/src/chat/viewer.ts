/**
 * A picture from a message at its full size, in Groundwork's dialog: it fits
 * the screen and Close, Esc or the backdrop puts it away. The chat holds one
 * and opens it for any thumbnail or `[Image N]` link.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import { css, html, LitElement } from "lit";
import { createRef, ref } from "lit/directives/ref.js";

export interface Shown {
  readonly src: string;
  readonly name: string;
}

export class ImageViewer extends LitElement {
  static override readonly properties = {
    shown: { state: true },
  };

  static override readonly styles = css`
    img {
      display: block;
      max-width: 100%;
      max-height: 70dvh;
      margin-inline: auto;
      object-fit: contain;
    }
  `;

  declare private shown: Shown | undefined;

  private readonly dialog = createRef<GwDialog>();

  constructor() {
    super();
    this.shown = undefined;
  }

  /** Opens the dialog on a picture. */
  async show(picture: Shown) {
    this.shown = picture;
    await this.updateComplete;
    this.dialog.value?.show();
  }

  private readonly onClose = (event: Event) => {
    // Its close is its own, not the chat's around it
    event.stopPropagation();
  };

  override render() {
    return html`<gw-dialog
      heading=${this.shown?.name ?? ""}
      ${ref(this.dialog)}
      @close=${this.onClose}
    >
      ${
        this.shown === undefined
          ? html``
          : html`<img src=${this.shown.src} alt=${this.shown.name} data-full />`
      }
      <gw-button slot="actions" appearance="plain" variant="neutral" value=""
        >Close</gw-button
      >
    </gw-dialog>`;
  }
}

customElements.define("upkeep-image-viewer", ImageViewer);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-image-viewer": ImageViewer;
  }
}
