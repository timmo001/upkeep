/**
 * `upkeep-link-tabs`: the links opened from threads, tasks and chat, as tabs
 * inside the app. Each tab's page is its own element, made the first time the
 * tab is shown and then kept, so switching back doesn't reload it. Every tab
 * has an explicit open-in-browser button.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import { css, html, LitElement, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { AtomController, registry } from "./AtomController.ts";
import { phArrowSquareOut, phX } from "./icons.ts";
import { activeLinkTab, closeLinkTab, linkTabs } from "./link-tabs.ts";
import "./upkeep-link-page.ts";

export class UpkeepLinkTabs extends LitElement {
  static override styles = css`
    :host {
      display: flex;
      flex-direction: column;
      min-height: 0;
      height: 100%;
    }

    .strip {
      display: flex;
      flex: none;
      gap: var(--gw-space-1);
      align-items: center;
      padding-bottom: var(--gw-space-2);
      overflow-x: auto;
      border-bottom: var(--gw-border-width) solid var(--gw-color-border-quiet);
    }

    .tab {
      display: flex;
      flex: none;
      align-items: center;
      max-width: 14rem;
    }

    .panel {
      display: flex;
      flex: 1 1 auto;
      flex-direction: column;
      gap: var(--gw-space-2);
      min-height: 0;
      padding-top: var(--gw-space-2);
    }

    .panel[hidden] {
      display: none;
    }

    .bar {
      display: flex;
      flex: none;
      gap: var(--gw-space-2);
      align-items: center;
      justify-content: space-between;
    }

    .name {
      display: block;
      max-width: 10rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .address {
      overflow: hidden;
      min-width: 0;
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-s);
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  `;

  readonly #tabs = new AtomController(this, () => linkTabs);
  readonly #active = new AtomController(this, () => activeLinkTab);

  /** Tabs shown at least once, whose page is loaded and kept. */
  readonly #shown = new Set<string>();

  #external(url: string) {
    return html`<gw-button
      size="small"
      variant="neutral"
      appearance="outlined"
      icon=${phArrowSquareOut}
      ><a href=${url} target="_blank" rel="noopener noreferrer" data-external
        >Open in browser</a
      ></gw-button
    >`;
  }

  override render() {
    const tabs = this.#tabs.value;
    const active = this.#active.value;

    this.#shown.add(active);

    return tabs.length === 0
      ? html`<gw-empty-state heading="No links open"
          >Links from threads, tasks and chat open here.</gw-empty-state
        >`
      : html`<div class="strip" role="tablist" aria-label="Open links">
            ${repeat(
              tabs,
              (tab) => tab.url,
              (tab) =>
                html`<span class="tab">
                  <gw-button
                    size="small"
                    role="tab"
                    aria-selected=${tab.url === active ? "true" : "false"}
                    appearance=${tab.url === active ? "filled" : "plain"}
                    variant="neutral"
                    title=${tab.url}
                    @click=${() => registry.set(activeLinkTab, tab.url)}
                    >${html`<span class="name">${tab.label}</span>`}</gw-button
                  >
                  <gw-button
                    size="small"
                    appearance="plain"
                    variant="neutral"
                    labels="hide"
                    label=${`Close ${tab.label}`}
                    icon=${phX}
                    @click=${() => closeLinkTab(tab.url)}
                  ></gw-button>
                </span>`,
            )}
          </div>
          ${repeat(
            tabs,
            (tab) => tab.url,
            (tab) =>
              html`<div
                class="panel"
                role="tabpanel"
                ?hidden=${tab.url !== active}
              >
                <div class="bar">
                  <span class="address">${tab.url}</span>${this.#external(
                    tab.url,
                  )}
                </div>
                ${
                  this.#shown.has(tab.url)
                    ? html`<upkeep-link-page
                        .url=${tab.url}
                        .label=${tab.label}
                      ></upkeep-link-page>`
                    : nothing
                }
              </div>`,
          )}`;
  }
}

customElements.define("upkeep-link-tabs", UpkeepLinkTabs);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-link-tabs": UpkeepLinkTabs;
  }
}
