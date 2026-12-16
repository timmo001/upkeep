/**
 * `upkeep-app`: the dashboard's frame, groundwork's app bar with the brand,
 * which leads to the one-page app where Upkeep opens, the quick search that
 * takes you to every page and what's in it, the version and its commits, the
 * theme picker and sign out,
 * and the page the route picks. In the Home Assistant sidebar it takes the
 * whole screen, with Home Assistant's sidebar a button away in the bar.
 */
import "@timmo001/groundwork-ui/define/gw-app-bar.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-theme-picker.ts";
import { GwThemePicker } from "@timmo001/groundwork-ui/gw-theme-picker.ts";
import { Predicate } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import logo from "../favicon.svg";
import { AtomController, registry } from "./AtomController.ts";
import { androidApp } from "./android-app.ts";
import { phSidebar, phSignOut } from "./icons.ts";
import { bindTheme, offerDesktopTheme } from "./theme.ts";
import { shared } from "./ui.ts";
import {
  chatHref,
  desktopTheme,
  homeAssistantKiosk,
  live,
  Route,
  route,
  toggleHomeAssistantSidebar,
  token,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import "./upkeep-activity.ts";
import "./upkeep-attention.ts";
import "./upkeep-attention-item.ts";
import "./upkeep-capture-sheet.ts";
import "./upkeep-chat.ts";
import "./upkeep-job.ts";
import "./upkeep-overview.ts";
import "./upkeep-pwa.ts";
import "./upkeep-releases.ts";
import "./upkeep-reports.ts";
import "./upkeep-repo.ts";
import "./upkeep-repos.ts";
import "./upkeep-run.ts";
import "./upkeep-runs-page.ts";
import "./upkeep-search.ts";
import "./upkeep-shepherd.ts";
import "./upkeep-skills.ts";
import "./upkeep-version.ts";
import "./upkeep-sources.ts";
import "./upkeep-proposals.ts";
import "./upkeep-wiki.ts";

export class UpkeepApp extends LitElement {
  static override styles = [
    shared,
    css`
      .brand {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-2);
        color: var(--gw-color-text-strong);
        font-weight: var(--gw-font-weight-strong);
        text-decoration: none;
        white-space: nowrap;
      }

      .brand img {
        width: 1.5rem;
        height: 1.5rem;
      }

      .brand .muted {
        font-weight: normal;
        font-size: var(--gw-font-size-s);
      }

      /* A phone's app bar has no room for the reconnecting note or the name:
         the logo stays the link, named for assistive tech, and the quick
         search keeps the room for its page name */
      @media (max-width: 36rem) {
        .brand .muted {
          display: none;
        }

        .brand {
          justify-content: center;
          min-inline-size: var(--gw-target-min, 2.5rem);
          min-block-size: var(--gw-target-min, 2.5rem);
        }

        .brand-name {
          position: absolute;
          inline-size: 1px;
          block-size: 1px;
          overflow: hidden;
          clip-path: inset(50%);
          white-space: nowrap;
        }
      }

      /* The quick search sits beside the brand, where the nav was, and the
         other actions keep to the end */
      upkeep-search {
        margin-inline-end: auto;
      }

      /* The picker takes the room it would need for every control, so keep
         what it shows at its end, beside Sign out */
      gw-app-bar gw-theme-picker {
        justify-content: flex-end;
      }

      /* The bottom gap matches gw-page's gap at the sides */
      main {
        padding: var(--gw-space-6) 0 var(--gw-space-3);
      }

      /* The one-page chat app fills the window right under the app bar */
      main.one-page {
        padding: 0;
      }
    `,
  ];

  readonly #token = new AtomController(this, () => token);

  readonly #route = new AtomController(this, () => route);

  readonly #desktopTheme = new AtomController(this, () => desktopTheme);

  // Keeps the server's changes coming for as long as the dashboard is open
  readonly #live = new AtomController(this, () => live);

  readonly #kiosk = new AtomController(this, () => homeAssistantKiosk);

  override willUpdate() {
    const result = this.#desktopTheme.value;

    if (AsyncResult.isSuccess(result)) offerDesktopTheme(result.value.theme);
  }

  override render() {
    const current = this.#route.value;

    const isOnePage =
      Predicate.isTagged(current, "Chat") ||
      Predicate.isTagged(current, "Capture") ||
      Predicate.isTagged(current, "Task") ||
      Predicate.isTagged(current, "Thread");

    return html`
      <upkeep-notices></upkeep-notices>
      <gw-app-bar size="wide">
        <a slot="brand" class="brand" href=${chatHref}
          ><img src=${logo} alt="" width="24" height="24" /><span
            class="brand-name"
            >Upkeep</span
          >${
            AsyncResult.isSuccess(this.#live.value) && !this.#live.value.value
              ? html`<span
                  class="muted"
                  title="Lost the server's live updates, trying again"
                  >reconnecting</span
                >`
              : nothing
          }</a
        >
        ${
          this.#kiosk.value
            ? html`<gw-button
                slot="actions"
                appearance="plain"
                variant="neutral"
                labels="hide"
                label="Home Assistant sidebar"
                icon=${phSidebar}
                @click=${toggleHomeAssistantSidebar}
                >Home Assistant sidebar</gw-button
              >`
            : nothing
        }
        <upkeep-search slot="actions"></upkeep-search>
        <upkeep-version slot="actions"></upkeep-version>
        <upkeep-install slot="actions"></upkeep-install>
        <gw-theme-picker
          slot="actions"
          no-import
          no-reset
          ${ref(this.#bindTheme)}
        ></gw-theme-picker>
        ${
          this.#token.value === ""
            ? nothing
            : html`<gw-button
                slot="actions"
                appearance="plain"
                variant="neutral"
                labels="hide"
                label="Sign out"
                icon=${phSignOut}
                @click=${(event: Event) =>
                  this.#signOutPopover?.show(
                    event.currentTarget instanceof Element
                      ? event.currentTarget
                      : undefined,
                  )}
                >Sign out</gw-button
              >`
        }
      </gw-app-bar>
      <gw-popover
        heading="Sign out?"
        confirm
        ${ref((element) => {
          this.#signOutPopover =
            element instanceof GwPopover ? element : undefined;
        })}
        @close=${this.#signOut}
      >
        <p>You'll need the admin token to sign back in.</p>
        <gw-button
          slot="actions"
          size="small"
          appearance="plain"
          variant="neutral"
          value="cancel"
          >Cancel</gw-button
        >
        <gw-button
          slot="actions"
          size="small"
          variant="danger"
          value="sign-out"
          icon=${phSignOut}
          >Sign out</gw-button
        >
      </gw-popover>
      <main class=${isOnePage ? "one-page" : ""}>
        ${
          isOnePage
            ? // One template for every route of the one-page app, so moving
              // between the chat, a task, a thread and Capture keeps the same
              // element and only the sheet that changes redraws
              html`<upkeep-chat
                .taskId=${Predicate.isTagged(current, "Task") ? current.id : ""}
                .threadId=${
                  Predicate.isTagged(current, "Thread") ? current.id : ""
                }
                .routeSessionId=${
                  Predicate.isTagged(current, "Chat") ? current.session : ""
                }
                .routeSessionMachine=${
                  Predicate.isTagged(current, "Chat") ? current.machine : ""
                }
              ></upkeep-chat>`
            : html`<gw-page size="wide">
                ${Route.$match(current, {
                  Chat: () => nothing,
                  Capture: () => nothing,
                  Task: () => nothing,
                  Thread: () => nothing,
                  Activity: () => html`<upkeep-activity></upkeep-activity>`,
                  Attention: () => html`<upkeep-attention></upkeep-attention>`,
                  AttentionItem: ({ url }) =>
                    html`<upkeep-attention-item
                      .url=${url}
                    ></upkeep-attention-item>`,
                  Shepherd: () => html`<upkeep-shepherd></upkeep-shepherd>`,
                  ShepherdPr: ({ id }) =>
                    html`<upkeep-shepherd-pr .prId=${id}></upkeep-shepherd-pr>`,
                  Skills: () => html`<upkeep-skills></upkeep-skills>`,
                  Releases: () => html`<upkeep-releases></upkeep-releases>`,
                  Sources: () => html`<upkeep-sources></upkeep-sources>`,
                  Proposals: () => html`<upkeep-proposals></upkeep-proposals>`,
                  Reports: () =>
                    html`<upkeep-reports
                      .reportId=${""}
                      .entryId=${""}
                    ></upkeep-reports>`,
                  Report: ({ id, entry }) =>
                    html`<upkeep-reports
                      .reportId=${id}
                      .entryId=${entry}
                    ></upkeep-reports>`,
                  Wiki: ({ tab, group }) =>
                    html`<upkeep-wiki
                      .tab=${tab}
                      .group=${group}
                      .path=${""}
                    ></upkeep-wiki>`,
                  WikiPage: ({ path }) =>
                    html`<upkeep-wiki
                      .tab=${"pages"}
                      .group=${""}
                      .path=${path}
                    ></upkeep-wiki>`,
                  Release: ({ repo }) =>
                    html`<upkeep-releases .repo=${repo}></upkeep-releases>`,
                  Repos: () => html`<upkeep-repos></upkeep-repos>`,
                  Repo: ({ repo }) =>
                    html`<upkeep-repo .repo=${repo}></upkeep-repo>`,
                  Jobs: () => html`<upkeep-overview></upkeep-overview>`,
                  Job: ({ id }) => html`<upkeep-job .jobId=${id}></upkeep-job>`,
                  Runs: () => html`<upkeep-runs-page></upkeep-runs-page>`,
                  Run: ({ id }) => html`<upkeep-run .runId=${id}></upkeep-run>`,
                })}
              </gw-page>`
        }
      </main>
      <upkeep-capture-sheet></upkeep-capture-sheet>
    `;
  }

  #bound = false;

  /** Ties the theme picker to the page's theme once, when it's first rendered. */
  readonly #bindTheme = (element: Element | undefined) => {
    if (this.#bound || !(element instanceof GwThemePicker)) return;

    this.#bound = true;
    bindTheme(element);
  };

  #signOutPopover: GwPopover | undefined;

  /** Signs out once the confirmation's Sign out closed it. */
  readonly #signOut = () => {
    if (this.#signOutPopover?.returnValue === "sign-out") {
      registry.set(token, "");
      void androidApp.then((app) => app?.clearToken());
    }
  };
}

customElements.define("upkeep-app", UpkeepApp);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-app": UpkeepApp;
  }
}
