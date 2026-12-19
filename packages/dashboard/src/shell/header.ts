/**
 * The page's header, `<upkeep-header>`, on Groundwork's app bar (which keeps
 * clear of a phone's status bar and cutout): the brand, then the command
 * menu's jump button, which is the way to every sheet (`<upkeep-search>`),
 * the buttons that collapse and expand the docked coordinators' and panel's
 * columns (as drawers they're on the phone bar), the theme picker (which a
 * phone leaves to the command menu), and Sign out, which asks first.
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
import {
  phClockCounterClockwise,
  phListBullets,
  phSidebar,
  phSignOut,
} from "../icons.ts";
import logo from "../../favicon.svg";
import "../search/index.ts";
import { columnKeys, openContext } from "./contexts.ts";
import { heldContext } from "./held.ts";
import { tokenKey } from "./remote.ts";
import { bindTheme } from "./theme.ts";

/** Where Groundwork's popups become sheets: a phone, upright or on its side. */
const phone = unsafeCSS(sheetQuery());

export class Header extends LitElement {
  static override readonly styles = css`
    :host {
      display: block;
      min-width: 0;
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
       other actions keep to the end */
    upkeep-search {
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

  /** Signs out once the confirmation's Sign out closed it: the token goes and the page starts again unpaired. */
  private readonly signOut = () => {
    if (this.signOutPopover?.returnValue !== "sign-out") return;

    localStorage.removeItem(tokenKey);
    location.reload();
  };

  /** A docked column's button, which collapses and expands it; a column that is a drawer has its button on the phone bar above the composer instead. */
  private drawerButton(side: "left" | "right", label: string, icon: string) {
    const open = this.openConsumer.value;

    if (open === undefined || open.drawers.includes(side)) return nothing;

    const showing = !open.collapsed.includes(side);

    const key = columnKeys[side];

    return html`<gw-button
      slot="actions"
      class="drawer"
      data-drawer=${side}
      appearance="plain"
      variant=${showing ? "accent" : "neutral"}
      labels="hide"
      label=${label}
      title=${`${showing ? "Hide" : "Show"} ${label.toLowerCase()} (${key})`}
      icon=${icon}
      aria-expanded=${showing}
      aria-keyshortcuts=${key}
      @click=${() => open.toggle(side)}
      >${label}</gw-button
    >`;
  }

  override render() {
    const open = this.openConsumer.value;
    const held = this.heldConsumer.value;
    const activity = open?.sheet === "activity";

    return html`
      <gw-app-bar size="wide">
        <a slot="brand" class="brand" href="./"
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
        <upkeep-search
          slot="actions"
          .held=${held?.items.length ?? 0}
        ></upkeep-search>
        ${
          // Where a column is a sheet the phone bar above the composer has Activity
          open !== undefined && open.drawers.length > 0
            ? nothing
            : html`<gw-button
                slot="actions"
                data-sheet="activity"
                appearance="outlined"
                variant=${activity ? "accent" : "neutral"}
                labels="auto"
                label="Activity"
                icon=${phClockCounterClockwise}
                toggle
                ?pressed=${activity}
                @click=${() =>
                  activity ? open?.close() : open?.open("activity")}
                >Activity</gw-button
              >`
        }
        ${this.drawerButton("left", "Coordinators", phListBullets)}
        ${this.drawerButton("right", "Needs you", phSidebar)}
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
