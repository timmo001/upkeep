/**
 * The Activity sheet's content, `<upkeep-activity>`: what's happening
 * beyond what needs him, one panel at a time under Groundwork's segmented
 * tabs: Runs and checks and the Log. Each tab is a list with its
 * filter bar and the picked row's detail beside it (see the shared layout in
 * `shell/master-detail.ts`), drawn only while it's the one showing, so a
 * closed tab follows no stream. A jump to one of them (`open("log")`,
 * Automations to its run, Work to its live items) opens this sheet on that
 * tab. The tab he last looked at is kept on this device and opens first next
 * time.
 */
import { ContextConsumer } from "@lit/context";
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { sheetQuery } from "@timmo001/groundwork-ui/adaptive.ts";
import { css, html, LitElement, nothing, unsafeCSS } from "lit";
import { html as staticHtml, unsafeStatic } from "lit/static-html.js";
import { openContext } from "../shell/contexts.ts";
import { areaOf, areasIn } from "../shell/registry.ts";
import { tabKey } from "./key.ts";

const tabs = () => areasIn("activity");

/** The tab he last looked at, kept on this device. */
const storage = getStorage();

export class Activity extends LitElement {
  static override readonly properties = { tab: { state: true } };

  static override readonly styles = css`
    :host {
      display: flex;
      flex: 1 1 auto;
      flex-direction: column;
      gap: var(--gw-space-2);
      box-sizing: border-box;
      min-height: 0;
      padding: 0;
    }

    gw-segmented {
      margin: var(--gw-space-2) var(--gw-space-3) 0;
    }

    /* Each tab fills the sheet; its list and its detail scroll inside it, not the sheet */
    upkeep-live,
    upkeep-log {
      flex: 1 1 auto;
      min-height: 0;
    }

    /* A tab still loading stands in at full height, as an area does in the shell's bottom sheet */
    @media ${unsafeCSS(sheetQuery())} {
      upkeep-live:not(:defined),
      upkeep-log:not(:defined) {
        min-block-size: 100dvh;
      }
    }

    /* A bottom sheet has no height of its own to fill: the tab scrolls in what is left under the tabs */
    upkeep-live[data-bottom],
    upkeep-log[data-bottom] {
      flex: none;
      block-size: calc(
        var(
            --gw-sheet-body-height,
            calc(var(--gw-sheet-height, 85vh) - 3.5rem)
          ) -
          4rem
      );
    }
  `;

  declare private tab: string;

  constructor() {
    super();

    const kept = storage.get(tabKey);

    this.tab =
      tabs().find((each) => each.id === kept)?.id ?? tabs()[0]?.id ?? "live";

    new ContextConsumer(this, {
      context: openContext,
      subscribe: true,
      callback: (open) => {
        const asked = open.target?.area;

        if (asked !== undefined && tabs().some((each) => each.id === asked))
          this.tab = asked;
      },
    });
  }

  override connectedCallback() {
    super.connectedCallback();

    for (const area of tabs()) void area.load();
  }

  private readonly onChange = (event: Event) => {
    if (event.currentTarget instanceof GwSegmented) {
      this.tab = event.currentTarget.value;
      storage.set(tabKey, this.tab);
    }
  };

  override render() {
    const shown = areaOf(this.tab);

    return html`<gw-segmented
        label="Activity"
        .options=${tabs().map((each) => ({ value: each.id, label: each.title }))}
        .value=${this.tab}
        @change=${this.onChange}
      ></gw-segmented>
      ${
        shown === undefined
          ? nothing
          : staticHtml`<${unsafeStatic(shown.tag)}></${unsafeStatic(shown.tag)}>`
      }`;
  }
}

customElements.define("upkeep-activity", Activity);
