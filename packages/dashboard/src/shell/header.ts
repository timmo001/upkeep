/**
 * The page's one header, `<upkeep-header>`, a single row across the whole
 * window on Groundwork's app bar (which keeps clear of a phone's status bar
 * and cutout). From the start: the button that collapses the docked
 * coordinators' column, a divider, then the open chat's group: the command
 * menu's jump button, which names where you are and is the way to every sheet
 * (`<upkeep-search>`), and the chat's own controls, which the chat draws into
 * the `session` slot (About, Start fresh, Compact and its menu). Then the
 * app's group: the note that the server is being reconnected to, Just ask (the
 * simple page, as a sheet over this one), the theme button (one button, its
 * picker in a popover) and Sign out, which asks first. Last, a divider and the
 * button that collapses the docked Needs-you column, or opens it where it's a
 * drawer. The two column buttons sit above their columns' sides at every
 * width, so neither moves as its column opens and closes.
 *
 * Where the row can't hold it all, the bar folds Sign out, then the theme
 * button, then Just ask into the chat's ⋮ menu, or into a More button of its
 * own while there's no ⋮. The column buttons and the chat's controls never
 * fold.
 *
 * The held count and `data-remote` come from the page's one held feed
 * (`heldContext`, `shell/held.ts`): `data-remote` says whether the server
 * answers the page's token: `connecting`, `connected`, `refused` (pair
 * again), `unreachable`, or `unpaired` when the page has no token.
 */
import { ContextConsumer, ContextProvider } from "@lit/context";
import { sheetQuery } from "@timmo001/groundwork-ui/adaptive.ts";
import "@timmo001/groundwork-ui/define/gw-app-bar.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-divider.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import "@timmo001/groundwork-ui/define/gw-theme-picker.ts";
import type { GwAppBar } from "@timmo001/groundwork-ui/gw-app-bar.ts";
import type { GwMenuButton } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { GwThemePicker } from "@timmo001/groundwork-ui/gw-theme-picker.ts";
import { css, html, LitElement, nothing, unsafeCSS } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { phChatTeardropDots, phSidebar, phSignOut } from "../icons.ts";
import "../search/index.ts";
import {
  columnKeys,
  headerMenuContext,
  openContext,
  runningContext,
} from "./contexts.ts";
import { handoverContext, heldContext, needCount } from "./held.ts";
import { signOut } from "./sign-out.ts";
import { bindTheme } from "./theme.ts";

/** Where Groundwork's popups become sheets: a phone, upright or on its side. */
const phone = unsafeCSS(sheetQuery());

export class Header extends LitElement {
  static override readonly styles = css`
    :host {
      display: block;
      min-width: 0;
      /* So a rule can ask how much room the row has in rem as the text size
         stands, which a media query can't */
      container-type: inline-size;
    }

    .start {
      display: flex;
      align-items: center;
      gap: var(--gw-space-2);
      min-width: 0;
    }

    /* The jump button keeps its room and the chat's controls give way first:
       a worker's title is cut short with an ellipsis before anything else
       moves */
    upkeep-search {
      flex: none;
    }

    ::slotted([slot="session"]) {
      flex: 0 1 auto;
      min-width: 0;
    }

    /* One sidebar icon for both columns: its filled side is the column the
       button hides, so the right one is the same icon turned round */
    gw-button[data-drawer="right"]::part(icon) {
      transform: scaleX(-1);
    }

    .drawer-slot {
      position: relative;
      display: inline-flex;
    }

    /* The count of what needs you, on the right column's button where the
       jump button has no room for it: a phone only. It sits on the button's
       corner, clear of the icon at its middle */
    .badge {
      display: none;
      position: absolute;
      inset-block-start: -0.25rem;
      inset-inline-end: -0.25rem;
      box-sizing: border-box;
      min-inline-size: 1rem;
      block-size: 1rem;
      padding-inline: 0.2rem;
      border-radius: var(--gw-radius-full, 999px);
      background: var(--gw-color-danger, #d33);
      color: var(--gw-color-on-danger, #fff);
      font-size: 0.65rem;
      line-height: 1rem;
      text-align: center;
      pointer-events: none;
    }

    .reconnecting {
      display: inline-flex;
      align-items: center;
      gap: var(--gw-space-2);
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-s);
      white-space: nowrap;
    }

    /* A phone's row has no room for the words: the ring stays, named for assistive tech */
    @media ${phone} {
      .reconnecting .note {
        display: none;
      }

      .start {
        gap: var(--gw-space-1);
      }

      /* The row has no room for the first divider */
      .start > gw-divider {
        display: none;
      }

      .badge {
        display: block;
      }
    }

    /* 320px with larger text: with everything folded, a worker's chat still
       needs the gaps and the second divider's room for its ⋮ */
    @container (max-width: 16rem) {
      .start {
        gap: 0;
        /* Inherited by the chat's controls, slotted in here */
        --upkeep-session-gap: 0px;
      }

      gw-divider[slot="end"] {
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

  private readonly running = new ContextConsumer(this, {
    context: runningContext,
    subscribe: true,
  });

  private readonly bar = createRef<GwAppBar>();

  /** Folded actions go into the chat's ⋮ while it's there. */
  private readonly takeMenu = (menu: GwMenuButton | undefined) => {
    const bar = this.bar.value;

    if (bar !== undefined) bar.overflowMenu = menu ?? null;
  };

  private bound = false;
  private signOutPopover: GwPopover | undefined;

  constructor() {
    super();
    new ContextProvider(this, {
      context: headerMenuContext,
      initialValue: this.takeMenu,
    });
  }

  /** Ties the theme picker to the page's theme once, when it's first drawn. */
  private readonly bindPicker = (element: Element | undefined) => {
    if (this.bound || !(element instanceof GwThemePicker)) return;

    this.bound = true;
    bindTheme(element);
  };

  private readonly keepPopover = (element: Element | undefined) => {
    this.signOutPopover = element instanceof GwPopover ? element : undefined;
  };

  /** Signs out once the confirmation's Sign out closed it. */
  private readonly signOut = () => {
    if (this.signOutPopover?.returnValue === "sign-out") signOut();
  };

  /**
   * A column's button, which collapses and expands a docked one and opens or
   * closes one that is a drawer: the left one is the first thing in the row,
   * the right one the last, so neither moves when its column opens or closes.
   * The left's tooltip says how many agents are running. The right one goes in
   * the bar's end slot, which never folds.
   */
  private drawerButton(side: "left" | "right", label: string, needs = 0) {
    const open = this.openConsumer.value;

    if (open === undefined) return nothing;

    const showing = open.drawers.includes(side)
      ? open.sheet === undefined && open.drawer === side
      : !open.collapsed.includes(side);

    const key = columnKeys[side];
    const running = this.running.value ?? 0;

    const note = side === "left" && running > 0 ? `, ${running} running` : "";
    const waiting = needs > 0 ? `, ${needs} need you` : "";

    return html`<span
      class="drawer-slot"
      slot=${side === "right" ? "end" : nothing}
      ><gw-button
        class="drawer"
        data-drawer=${side}
        appearance="plain"
        variant=${showing ? "accent" : "neutral"}
        labels="hide"
        label=${`${label}${waiting}`}
        title=${`${showing ? "Hide" : "Show"} ${label.toLowerCase()} (${key})${note}${waiting}`}
        icon=${phSidebar}
        aria-expanded=${showing}
        aria-keyshortcuts=${key}
        @click=${() => open.toggle(side)}
        >${label}</gw-button
      >${
        needs > 0
          ? html`<span class="badge" data-needs-badge aria-hidden="true"
              >${needs}</span
            >`
          : nothing
      }</span
    >`;
  }

  override render() {
    const held = this.heldConsumer.value;
    const needs = needCount(held?.items ?? [], this.handovers.value ?? 0);

    return html`
      <gw-app-bar size="full" ${ref(this.bar)}>
        <div slot="brand" class="start">
          ${this.drawerButton("left", "Coordinators")}
          <gw-divider orientation="vertical"></gw-divider>
          <upkeep-search .held=${needs}></upkeep-search>
          <slot name="session"></slot>
        </div>
        ${
          held?.connection === "unreachable"
            ? html`<span
                slot="actions"
                class="reconnecting"
                role="status"
                title="Lost the server, trying again"
                ><gw-spinner label="Reconnecting to the server"></gw-spinner
                ><span class="note">Reconnecting</span></span
              >`
            : nothing
        }
        <gw-button
          slot="actions"
          data-overflow
          data-just-ask
          appearance="plain"
          variant="neutral"
          labels="auto"
          label="Just ask"
          title="Just ask"
          icon=${phChatTeardropDots}
          @click=${() => this.openConsumer.value?.open("just-ask")}
          >Just ask</gw-button
        >
        <gw-theme-picker
          slot="actions"
          data-overflow
          layout="popover"
          no-import
          no-reset
          ${ref(this.bindPicker)}
        ></gw-theme-picker>
        <gw-button
          slot="actions"
          data-overflow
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
        <gw-divider slot="end" orientation="vertical"></gw-divider>
        ${this.drawerButton("right", "Needs you", needs)}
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
