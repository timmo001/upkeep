/**
 * The Activity sheet's content, `<upkeep-activity>`: what's happening
 * beyond what needs him, one panel at a time under Groundwork's segmented
 * tabs: Runs and checks, GitHub and the Log. Each tab is the area it always
 * was, drawn only while it's the one showing, so a closed tab follows no
 * stream. A jump to one of them (`open("log")`, Automations to its run,
 * Work to its live items) opens this sheet on that tab. The tab he last
 * looked at is kept on this device and opens first next time.
 */
import { ContextConsumer } from "@lit/context";
import { getStorage } from "@timmo001/groundwork-ui";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { css, html, LitElement, nothing } from "lit";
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
      flex-direction: column;
      gap: var(--gw-space-3);
      box-sizing: border-box;
      min-height: 100%;
      padding: 0 var(--gw-space-4) var(--gw-space-4);
    }

    /* Each tab fills the sheet and scrolls inside itself, not in a box of its own */
    upkeep-live,
    upkeep-github,
    upkeep-log {
      flex: 1 1 auto;
      border-block-end: 0;
      padding: 0;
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
