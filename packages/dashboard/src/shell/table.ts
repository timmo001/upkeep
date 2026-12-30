/**
 * What the sheets that are one `gw-table` share: cells kept from one draw to
 * the next, their styles, and reaching the rows the table draws in its own
 * shadow root.
 */
import type { GwTable, TableRow } from "@timmo001/groundwork-ui/gw-table.ts";
import { html, nothing, render, type TemplateResult } from "lit";
import type { Ref } from "lit/directives/ref.js";
import { since } from "../live/support.ts";

export const ago = (at: number, now: number) => {
  const found = since(at, now);

  return found === "now" ? "just now" : `${found} ago`;
};

/** A cell kept from one draw of its row to the next, with Lit changing only what differs. */
export const drawn =
  <Entry>(
    entryOf: (row: TableRow) => Entry | undefined,
    template: (entry: Entry) => TemplateResult,
  ) =>
  (row: TableRow, shown?: Node | string) => {
    const node =
      shown instanceof HTMLElement ? shown : document.createElement("span");

    const entry = entryOf(row);

    render(entry === undefined ? nothing : template(entry), node);

    return node;
  };

export const line =
  "display:flex;gap:var(--gw-space-2);align-items:center;min-width:0";

export const cut =
  "min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";

export const wrapped =
  "min-width:0;white-space:normal;overflow-wrap:break-word";

// One line cut off, or on as many as it needs once the table folds, where
// there's no tooltip to read it by: only the table's `display` says which
export const named = (name: string) =>
  html`<span style="display:var(--gw-table-if-unfolded, contents)"
      ><span style=${cut}>${name}</span></span
    ><span style="display:var(--gw-table-if-folded, none)"
      ><span style=${wrapped}>${name}</span></span
    >`;

export class TableRows {
  constructor(private readonly table: Ref<GwTable>) {}

  /** An element the table draws in its own shadow root. */
  find(selector: string) {
    const found = this.table.value?.shadowRoot?.querySelector(selector);

    return found instanceof HTMLElement ? found : undefined;
  }

  scroller() {
    return this.find(".scroller");
  }

  private button(id: string) {
    return this.find(`tr[data-key="row:${CSS.escape(id)}"] > td > .press`);
  }

  /** The row's button, which the table draws once the row is in view: else the row Tab reaches, so the focus stays in the list. */
  focus(id: string) {
    (this.button(id) ?? this.find(`td > .press[tabindex="0"]`))?.focus();
  }

  /** The focus back on a row once the table has drawn, at the scroll the list had. */
  async returnFocus(id: string, scroll: number | undefined) {
    await this.table.value?.updateComplete;

    const scroller = this.scroller();

    if (scroller !== undefined && scroll !== undefined)
      scroller.scrollTop = scroll;

    // A row not drawn yet needs one frame laid out; a tab in the background gets it on its return
    if (this.button(id) === undefined)
      await new Promise((painted) =>
        window.requestAnimationFrame(() => window.setTimeout(painted)),
      );

    this.focus(id);
  }
}
