/**
 * The page's header, `<upkeep-header>`, on Groundwork's app bar (which keeps
 * clear of a phone's status bar and cutout): the brand, then the command
 * menu's jump button, which is the way to every sheet (`<upkeep-search>`),
 * the buttons that open and close the coordinators' and the panel's drawers
 * on the screens where those are drawers, the theme picker, and Sign out,
 * which asks first.
 *
 * The held count subscribes to `held.changes`, then loads `held.list` of
 * open items and applies any change that landed first over it, so nothing
 * held between the two is missed; after that it applies one item at a time.
 * A dropped stream reconnects and loads the list again. `data-remote` says
 * whether the server answers the page's token: `connecting`, `connected`,
 * `refused` (pair again), `unreachable`, or `unpaired` when the page has no
 * token.
 */
import { ContextConsumer } from "@lit/context";
import type { HeldId } from "@upkeep/api/ids";
import * as Held from "@upkeep/api/held/Service";
import { unauthorized } from "@upkeep/api/remote";
import "@timmo001/groundwork-ui/define/gw-app-bar.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-theme-picker.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { GwThemePicker } from "@timmo001/groundwork-ui/gw-theme-picker.ts";
import { type Cause, Effect, Fiber, Option, Schedule, Stream } from "effect";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { phListBullets, phSidebar, phSignOut } from "../icons.ts";
import logo from "../../favicon.svg";
import "../search/index.ts";
import { columnKeys, openContext, remoteContext } from "./contexts.ts";
import { type Remote, tokenKey } from "./remote.ts";
import { bindTheme } from "./theme.ts";

export type Connection =
  "connecting" | "connected" | "refused" | "unreachable" | "unpaired";

export class Header extends LitElement {
  static override readonly properties = {
    held: { state: true },
    connection: { state: true },
  };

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

    /* The jump button sits beside the brand, where the nav was, and the
       other actions keep to the end */
    upkeep-search {
      margin-inline-end: auto;
    }

    /* The picker takes the room it would need for every control, so keep
       what it shows at its end, beside Sign out */
    gw-theme-picker {
      justify-content: flex-end;
    }
  `;

  /** The open held items' ids, kept as the stream changes them. */
  declare private held: ReadonlySet<HeldId>;
  declare private connection: Connection;

  private readonly openConsumer = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
  });

  private watching: Fiber.Fiber<void> | undefined;
  private bound = false;
  private signOutPopover: GwPopover | undefined;

  constructor() {
    super();
    this.held = new Set();
    this.connection = "unpaired";

    new ContextConsumer(this, {
      context: remoteContext,
      subscribe: true,
      callback: (remote) => this.watch(remote),
    });
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.stop();
  }

  private stop() {
    if (this.watching !== undefined)
      void Effect.runFork(Fiber.interrupt(this.watching));

    this.watching = undefined;
  }

  private watch(remote: Remote | undefined) {
    this.stop();

    if (remote === undefined) {
      this.connection = "unpaired";

      return;
    }

    this.connection = "connecting";

    const loaded = (open: ReadonlyArray<{ readonly id: HeldId }>) => {
      this.held = new Set(open.map((item) => item.id));
      this.connection = "connected";
    };

    const changed = (item: { readonly id: HeldId; readonly state: string }) => {
      const has = this.held.has(item.id);

      if (item.state === "open" && !has)
        this.held = new Set(this.held).add(item.id);

      if (item.state !== "open" && has) {
        const rest = new Set(this.held);

        rest.delete(item.id);
        this.held = rest;
      }
    };

    const failed = (cause: Cause.Cause<unknown>) => {
      this.connection = Option.isSome(unauthorized(cause))
        ? "refused"
        : "unreachable";
    };

    const follow = Effect.gen(function* () {
      const held = yield* Held.Service;
      // Changes that land before the list does are applied over it, so
      // nothing held between the two is missed
      const early: Array<{ readonly id: HeldId; readonly state: string }> = [];
      let listed = false;

      const following = yield* held.changes().pipe(
        Stream.runForEach((item) =>
          Effect.sync(() => (listed ? changed(item) : early.push(item))),
        ),
        Effect.forkChild({ startImmediately: true }),
      );

      loaded(yield* held.list({ states: ["open"] }));

      for (const item of early) changed(item);

      listed = true;

      yield* Fiber.join(following);
    }).pipe(
      Effect.tapCause((cause) => Effect.sync(() => failed(cause))),
      Effect.sandbox,
      // A refused token stays refused until the page pairs again
      Effect.retry({
        schedule: Schedule.spaced("5 seconds"),
        while: (cause) => Option.isNone(unauthorized(cause)),
      }),
      // A stream the server ended reconnects and loads the list again
      Effect.repeat(Schedule.spaced("1 second")),
      Effect.ignore,
    );

    this.watching = remote.runFork(follow);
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

  /** Signs out once the confirmation's Sign out closed it: the token goes and the page starts again unpaired. */
  private readonly signOut = () => {
    if (this.signOutPopover?.returnValue !== "sign-out") return;

    localStorage.removeItem(tokenKey);
    location.reload();
  };

  /** A column's button: it collapses and expands the docked column, or opens and closes its drawer on a narrow screen. */
  private drawerButton(side: "left" | "right", label: string, icon: string) {
    const open = this.openConsumer.value;

    if (open === undefined) return nothing;

    const docked = !open.drawers.includes(side);

    const showing = docked
      ? !open.collapsed.includes(side)
      : // A drawer is showing when it's open and no sheet covers it
        open.sheet === undefined && open.drawer === side;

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
    return html`
      <gw-app-bar size="wide">
        <a slot="brand" class="brand" href="./"
          ><img src=${logo} alt="" width="24" height="24" /><span
            class="brand-name"
            >Upkeep</span
          >${
            this.connection === "unreachable"
              ? html`<span class="muted" title="Lost the server, trying again"
                  >reconnecting</span
                >`
              : nothing
          }</a
        >
        <upkeep-search slot="actions" .held=${this.held.size}></upkeep-search>
        ${this.drawerButton("left", "Coordinators", phListBullets)}
        ${this.drawerButton("right", "Panel", phSidebar)}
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
    `;
  }

  override updated() {
    this.dataset["remote"] = this.connection;
  }
}

customElements.define("upkeep-header", Header);
