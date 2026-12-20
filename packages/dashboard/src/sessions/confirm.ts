/**
 * Asks before sessions are archived, in Groundwork's dialog: what happens,
 * the titles that go (the first few, the rest in a fold) and Archive. The
 * left column's bulk Archive and a coordinator's own Archive, from its row or
 * the chat header's menu, share it: `ask` resolves true only when Archive is
 * pressed, and false for Cancel, Esc, the backdrop or another ask.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import { css, html, LitElement, nothing } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { phArchive } from "../icons.ts";

/** How many titles the dialog lists before folding the rest away. */
const listedBeforeFold = 6;

export interface Request {
  readonly heading: string;
  readonly note: string;
  readonly titles: ReadonlyArray<string>;
  readonly label: string;
}

export class ArchiveDialog extends LitElement {
  static override readonly properties = {
    asking: { state: true },
  };

  static override readonly styles = css`
    p {
      margin: 0;
    }

    ul {
      padding-inline-start: var(--gw-space-5, 1.25rem);
      margin: var(--gw-space-2, 0.5rem) 0;
    }

    li {
      overflow-wrap: anywhere;
    }
  `;

  declare private asking: Request | undefined;

  private readonly dialog = createRef<GwDialog>();
  private answer: ((archive: boolean) => void) | undefined;

  constructor() {
    super();
    this.asking = undefined;
  }

  /** Opens the dialog for what's asked; resolves true once Archive is pressed. */
  async ask(request: Request) {
    this.answer?.(false);
    this.asking = request;
    await this.updateComplete;

    return new Promise<boolean>((resolve) => {
      this.answer = resolve;
      this.dialog.value?.show();
    });
  }

  private readonly onClose = (event: Event) => {
    // Its close is its own, not the column's around it
    event.stopPropagation();

    const answer = this.answer;

    this.answer = undefined;
    answer?.(this.dialog.value?.returnValue === "archive");
  };

  private titles(titles: ReadonlyArray<string>) {
    return html`<ul>
      ${titles.map((title) => html`<li>${title}</li>`)}
    </ul>`;
  }

  override render() {
    const asking = this.asking;
    const folded = asking?.titles.slice(listedBeforeFold) ?? [];

    return html`<gw-dialog
      heading=${asking?.heading ?? ""}
      ${ref(this.dialog)}
      @close=${this.onClose}
    >
      <p>${asking?.note}</p>
      ${this.titles(asking?.titles.slice(0, listedBeforeFold) ?? [])}
      ${
        folded.length === 0
          ? nothing
          : html`<gw-expansion heading=${`${folded.length} more`}>
              ${this.titles(folded)}
            </gw-expansion>`
      }
      <gw-button slot="actions" appearance="plain" variant="neutral" value=""
        >Cancel</gw-button
      >
      <gw-button
        slot="actions"
        variant="danger"
        icon=${phArchive}
        value="archive"
        data-archive
        >${asking?.label}</gw-button
      >
    </gw-dialog>`;
  }
}

customElements.define("upkeep-archive-dialog", ArchiveDialog);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-archive-dialog": ArchiveDialog;
  }
}
