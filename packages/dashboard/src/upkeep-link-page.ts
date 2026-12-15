/**
 * `upkeep-link-page`: the page behind one link tab. A pull request or issue
 * Upkeep already reads shows its own view, since GitHub forbids framing, and
 * so does a link to an Inbox thread, whichever machine's Inbox it names. Any
 * other page is asked of the server, which can read the headers the browser
 * can't: one that allows framing loads in the tab, and one that forbids it
 * says so instead of showing an empty frame.
 */
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { AsyncResult } from "effect/reactivity";
import { Domain } from "@upkeep/api";
import { css, html, LitElement } from "lit";
import { AtomController } from "./AtomController.ts";
import { attention, linkFraming } from "./upkeep.ts";
import "./upkeep-attention-item.ts";
import "./upkeep-inbox-thread.ts";

export class UpkeepLinkPage extends LitElement {
  static override properties = {
    url: { attribute: false },
    label: { attribute: false },
  };

  static override styles = css`
    :host {
      display: flex;
      flex: 1 1 auto;
      flex-direction: column;
      min-height: 0;
    }

    iframe {
      flex: 1 1 auto;
      width: 100%;
      min-height: 0;
      background: var(--gw-color-surface-lower);
      border: var(--gw-border-width) solid var(--gw-color-border-quiet);
      border-radius: var(--gw-radius-panel);
    }

    .scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
    }

    /* The frame's place while the server says whether it can be framed */
    .loading {
      display: flex;
      flex: 1 1 auto;
      min-height: 0;
    }

    .loading gw-skeleton {
      flex: 1 1 auto;
      --gw-skeleton-radius: var(--gw-radius-panel);
    }
  `;

  declare url: string;
  declare label: string;

  readonly #attention = new AtomController(this, () => attention);

  readonly #framing = new AtomController(this, () => linkFraming(this.url));

  override render() {
    const threadId = Domain.inboxThreadIdOf(this.url);

    if (threadId !== null) {
      return html`<div class="scroll">
        <upkeep-inbox-thread .threadId=${threadId}></upkeep-inbox-thread>
      </div>`;
    }

    const page = this.#attention.value;

    if (
      AsyncResult.isSuccess(page) &&
      page.value.items.some((item) => item.url === this.url)
    ) {
      return html`<div class="scroll">
        <upkeep-attention-item
          .url=${this.url}
          .embedded=${true}
        ></upkeep-attention-item>
      </div>`;
    }

    const framing = this.#framing.value;

    if (!AsyncResult.isSuccess(framing)) {
      return html`<div class="loading" aria-busy="true" aria-label="Loading">
        <gw-skeleton></gw-skeleton>
      </div>`;
    }

    return framing.value.frameable
      ? html`<iframe
          title=${this.label}
          src=${this.url}
          referrerpolicy="no-referrer"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
        ></iframe>`
      : html`<gw-empty-state heading=${this.label}
          >This page doesn't allow being shown inside another site, and Upkeep
          isn't reading it. Open it in your browser.</gw-empty-state
        >`;
  }
}

customElements.define("upkeep-link-page", UpkeepLinkPage);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-link-page": UpkeepLinkPage;
  }
}
