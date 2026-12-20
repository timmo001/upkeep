/**
 * The page's header, `<upkeep-header>`, on Groundwork's app bar (which keeps
 * clear of a phone's status bar and cutout): the button that collapses the
 * docked coordinators' column, then the brand, then the command menu's jump
 * button, which is the way to every sheet (`<upkeep-search>`), the theme
 * picker (which a phone leaves to the command menu), Sign out, which asks
 * first, and last the button that collapses the docked Needs-you column, or
 * opens it where it's a drawer. Each
 * column button sits above its column and stays put as the column opens and
 * closes; on a phone the columns' buttons are on the phone bar.
 *
 * The held count and `data-remote` come from the page's one held feed
 * (`heldContext`, `shell/held.ts`): `data-remote` says whether the server
 * answers the page's token: `connecting`, `connected`, `refused` (pair
 * again), `unreachable`, or `unpaired` when the page has no token.
 */
import { ContextConsumer } from "@lit/context";
import { sheetQuery } from "@timmo001/groundwork-ui";
import "@timmo001/groundwork-ui/define/gw-app-bar.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-theme-picker.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { GwThemePicker } from "@timmo001/groundwork-ui/gw-theme-picker.ts";
import { css, html, LitElement, nothing, unsafeCSS } from "lit";
import { ref } from "lit/directives/ref.js";
import { clearAppToken } from "../android-app.ts";
import { phSidebar, phSignOut } from "../icons.ts";
import logo from "../../favicon.svg";
import "../search/index.ts";
import { columnKeys, openContext } from "./contexts.ts";
import { handoverContext, heldContext, needCount } from "./held.ts";
import { tokenKey } from "./remote.ts";
import { bindTheme } from "./theme.ts";
import { forgetWorkerSession } from "./worker-session.ts";

/** Where Groundwork's popups become sheets: a phone, upright or on its side. */
const phone = unsafeCSS(sheetQuery());

export class Header extends LitElement {
  static override readonly styles = css`
    :host {
      display: block;
      min-width: 0;
    }

    .start {
      display: flex;
      align-items: center;
      gap: var(--gw-space-2);
    }

    /* One sidebar icon for both columns: its filled side is the column the
       button hides, so the right one is the same icon turned round */
    gw-button[data-drawer="right"]::part(icon) {
      transform: scaleX(-1);
    }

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
       the logo stays the link, named for assistive tech, and the jump button
       keeps the room for its page name */
    @media ${phone} {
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

    /* The jump button sits beside the brand, where the nav was, and the
       other actions keep to the end. It keeps the width its label needs: the
       theme picker below gives up room first */
    upkeep-search {
      flex: none;
      margin-inline-end: auto;
    }

    /* The picker takes the room it would need for every control, so keep
       what it shows at its end, beside Sign out. On a phone it's left to the
       command menu, which offers every theme, so the jump button keeps the
       room for its page name */
    gw-theme-picker {
      justify-content: flex-end;
    }

    @media ${phone} {
      gw-theme-picker {
        display: none;
      }
    }
  `;

  private readonly openConsumer = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
  });

  private readonly heldConsumer = new ContextConsumer(this, {
    context: heldContext,
    subscribe: true,
  });

  private readonly handovers = new ContextConsumer(this, {
    context: handoverContext,
    subscribe: true,
  });

  private bound = false;
  private signOutPopover: GwPopover | undefined;

  /** Ties the theme picker to the page's theme once, when it's first drawn. */
  private readonly bindPicker = (element: Element | undefined) => {
    if (this.bound || !(element instanceof GwThemePicker)) return;

    this.bound = true;
    bindTheme(element);
  };

  private readonly keepPopover = (element: Element | undefined) => {
    this.signOutPopover = element instanceof GwPopover ? element : undefined;
  };

  /** Signs out once the confirmation's Sign out closed it: the token goes, with the copy the service worker answers notifications from and the one the Android app keeps, and the page starts again unpaired. */
  private readonly signOut = () => {
    if (this.signOutPopover?.returnValue !== "sign-out") return;

    localStorage.removeItem(tokenKey);
    void Promise.all([clearAppToken(), forgetWorkerSession()]).then(() =>
      location.reload(),
    );
  };

  /**
   * A column's button, which collapses and expands a docked one and opens or
   * closes one that is a drawer: the left one is the first thing in the bar,
   * above its column, and the right one the last, above its own, so neither
   * moves when its column opens or closes. On a phone, where the left is a
   * drawer too, both buttons are on the phone bar above the composer instead.
   */
  private drawerButton(side: "left" | "right", label: string) {
    const open = this.openConsumer.value;

    if (open === undefined || open.drawers.includes("left")) return nothing;

    const showing = open.drawers.includes(side)
      ? open.sheet === undefined && open.drawer === side
      : !open.collapsed.includes(side);

    const key = columnKeys[side];

    return html`<gw-button
      slot=${side === "right" ? "actions" : nothing}
      class="drawer"
      data-drawer=${side}
      appearance="plain"
      variant=${showing ? "accent" : "neutral"}
      labels="hide"
      label=${label}
      title=${`${showing ? "Hide" : "Show"} ${label.toLowerCase()} (${key})`}
      icon=${phSidebar}
      aria-expanded=${showing}
      aria-keyshortcuts=${key}
      @click=${() => open.toggle(side)}
      >${label}</gw-button
    >`;
  }

  override render() {
    const held = this.heldConsumer.value;

    return html`
      <gw-app-bar size="wide">
        <div slot="brand" class="start">
          ${this.drawerButton("left", "Coordinators")}
          <a class="brand" href="./"
            ><img src=${logo} alt="" width="24" height="24" /><span
              class="brand-name"
              >Upkeep</span
            >${
              held?.connection === "unreachable"
                ? html`<span class="muted" title="Lost the server, trying again"
                    >reconnecting</span
                  >`
                : nothing
            }</a
          >
        </div>
        <upkeep-search
          slot="actions"
          .held=${needCount(held?.items ?? [], this.handovers.value ?? 0)}
        ></upkeep-search>
        <gw-theme-picker
          slot="actions"
          no-import
          no-reset
          ${ref(this.bindPicker)}
        ></gw-theme-picker>
        <gw-button
          slot="actions"
          data-sign-out
          appearance="plain"
          variant="neutral"
          labels="hide"
          label="Sign out"
          icon=${phSignOut}
          @click=${(event: Event) =>
            this.signOutPopover?.show(
              event.currentTarget instanceof Element
                ? event.currentTarget
                : undefined,
            )}
          >Sign out</gw-button
        >
        ${this.drawerButton("right", "Needs you")}
      </gw-app-bar>
      <gw-popover
        heading="Sign out?"
        confirm
        ${ref(this.keepPopover)}
        @close=${this.signOut}
      >
        <p>You'll need to pair this device again to sign back in.</p>
        <gw-button
          slot="actions"
          size="small"
          variant="danger"
          value="sign-out"
          icon=${phSignOut}
          >Sign out</gw-button
        >
      </gw-popover>
    `;
  }

  override updated() {
    this.dataset["remote"] = this.heldConsumer.value?.connection ?? "unpaired";
  }
}

customElements.define("upkeep-header", Header);
