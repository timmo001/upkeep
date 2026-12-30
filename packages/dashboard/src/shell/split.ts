/**
 * The frame of a sheet that is a list with a detail, `<upkeep-split>`: the
 * list in the `list` slot on the left and the detail in the `detail` slot on
 * the right, side by side with a handle that resizes the list, and, when the
 * sheet sets `page` (on a narrow screen), one of them filling the sheet as a
 * page of its own. The list's width is kept on this device under
 * `storage-key`. What goes in the slots, what picking does and the history
 * entry it adds belong to the sheet; the frame only lays them out, so every
 * wide sheet shares one layout and one handle.
 */
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import "@timmo001/groundwork-ui/define/gw-resize-handle.ts";
import { GwResizeHandle } from "@timmo001/groundwork-ui/gw-resize-handle.ts";
import { Option, Schema } from "effect";
import { css, html, LitElement, nothing } from "lit";

const storage = getStorage();

/** Below this the list and the detail are pages of their own, as Groundwork's side layout turns its column into a sheet at the same width. */
export const splitNarrowQuery = "(width < 60rem)";

/** The list's width in rem: what it starts at, and what its handle moves between. */
const listRem = { min: 20, fallback: 32, max: 48 } as const;

const decodeWidth = Schema.decodeUnknownOption(
  Schema.Finite.check(Schema.isGreaterThan(0)),
);

export class Split extends LitElement {
  static override readonly properties = {
    page: { reflect: true },
    storageKey: { attribute: "storage-key" },
    listDefault: { type: Number, attribute: "list-default" },
    width: { state: true },
  };

  static override readonly styles = css`
    :host {
      position: relative;
      display: grid;
      flex: 1;
      grid-template-columns:
        var(--list, 32rem)
        minmax(0, 1fr);
      min-height: 0;
      --list: min(var(--list-width, 32rem), calc(100% - 24rem));
    }

    :host([page]) {
      grid-template-columns: minmax(0, 1fr);
    }

    .pane {
      min-width: 0;
      min-height: 0;
      overflow: hidden auto;
      overscroll-behavior: contain;
    }

    .list {
      overflow: hidden;
      border-inline-end: var(--gw-border-width) solid
        var(--gw-color-border-quiet);
    }

    :host([page]) .list {
      border-inline-end: 0;
    }

    :host([page="list"]) .detail,
    :host([page="detail"]) .list {
      display: none;
    }

    .detail {
      padding-inline: var(--gw-space-4);
      padding-block-end: var(--gw-space-6);
    }

    :host([page]) .detail {
      padding-inline: var(--gw-space-3);
    }

    gw-resize-handle {
      position: absolute;
      inset-block: 0;
      inset-inline-start: calc(
        var(--list) - var(--gw-resize-handle-size, 1.5rem) / 2
      );
      z-index: 2;
    }

    :host(:has(gw-resize-handle[dragging])) {
      cursor: col-resize;
      user-select: none;
    }
  `;

  /** Which of the two fills the sheet; none while they sit side by side. */
  declare page: "list" | "detail" | undefined;
  declare storageKey: string | undefined;
  /** The list's width in rem until its handle is used, for a list wider than most. */
  declare listDefault: number | undefined;
  /** The list's width in pixels, as its handle set it; none while it is at its default. */
  declare private width: number | undefined;

  private rem = 16;

  constructor() {
    super();
    this.page = undefined;
    this.storageKey = undefined;
    this.listDefault = undefined;
    this.width = undefined;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.rem =
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize) ||
      16;
    this.width = this.stored();
  }

  private stored() {
    return this.storageKey === undefined
      ? undefined
      : Option.getOrUndefined(decodeWidth(storage.get(this.storageKey)));
  }

  private handled(event: Event) {
    const handle = event.currentTarget;

    return handle instanceof GwResizeHandle ? handle : undefined;
  }

  private readonly onInput = (event: Event) => {
    const handle = this.handled(event);

    if (handle !== undefined) this.width = handle.value;
  };

  private readonly onChange = (event: Event) => {
    const handle = this.handled(event);

    if (handle === undefined) return;

    this.width = handle.value;

    if (this.storageKey !== undefined)
      storage.set(this.storageKey, handle.value);
  };

  private readonly onCancel = () => {
    this.width = this.stored();
  };

  override willUpdate() {
    this.style.setProperty(
      "--list-width",
      this.width !== undefined
        ? `${this.width}px`
        : this.listDefault === undefined
          ? ""
          : `${this.listDefault}rem`,
    );
  }

  override render() {
    const { rem } = this;
    const fallback = this.listDefault ?? listRem.fallback;

    return html`
      <div class="pane list"><slot name="list"></slot></div>
      ${
        this.page === undefined
          ? html`<gw-resize-handle
              label="Resize the list"
              grow="end"
              min=${listRem.min * rem}
              max=${listRem.max * rem}
              default-value=${fallback * rem}
              .value=${this.width ?? fallback * rem}
              @input=${this.onInput}
              @change=${this.onChange}
              @cancel=${this.onCancel}
            ></gw-resize-handle>`
          : nothing
      }
      <div class="pane detail"><slot name="detail"></slot></div>
    `;
  }
}

customElements.define("upkeep-split", Split);
