/**
 * The page's header, `<upkeep-header>`: a button for each sheet the
 * registry marks as a launcher, Decisions carrying how many held items are
 * open, Search among them, and on narrow and phone screens the buttons that
 * open and close the coordinators' and the coordinator panel's drawers.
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
import { type Cause, Effect, Fiber, Option, Schedule, Stream } from "effect";
import { css, html, LitElement } from "lit";
import { openContext, remoteContext } from "./contexts.ts";
import { areas } from "./registry.ts";
import type { Remote } from "./remote.ts";

export type Connection =
  "connecting" | "connected" | "refused" | "unreachable" | "unpaired";

const launchers = areas.filter(
  (area): area is Extract<(typeof areas)[number], { launcher: true }> =>
    area.launcher,
);

export class Header extends LitElement {
  static override readonly properties = {
    held: { state: true },
    connection: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      min-width: 0;
      border-block-end: 1px solid var(--gw-color-border-quiet, GrayText);
    }

    h1 {
      font-size: var(--gw-font-size-m, 1rem);
      font-weight: var(--gw-font-weight-strong, 600);
      color: var(--gw-color-text-strong, CanvasText);
      margin: 0 auto 0 0;
      white-space: nowrap;
    }

    nav {
      display: flex;
      flex-wrap: wrap;
      gap: var(--gw-space-1, 0.25rem);
      min-width: 0;
    }

    button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: var(--gw-space-1, 0.25rem);
      min-height: var(--gw-target-min, 2.75rem);
      padding: 0 var(--gw-space-3, 0.75rem);
      border: 1px solid var(--gw-color-border-quiet, GrayText);
      border-radius: var(--gw-radius-control, 8px);
      background: var(--gw-color-fill-neutral-resting, ButtonFace);
      color: var(--gw-color-text-primary, ButtonText);
      font: inherit;
      font-size: var(--gw-font-size-s, 0.875rem);
      white-space: nowrap;
      cursor: pointer;
    }

    button:hover {
      background: var(--gw-color-fill-neutral-hovered, ButtonFace);
    }

    button:focus-visible {
      outline: 2px solid var(--gw-color-focus, Highlight);
      outline-offset: 2px;
    }

    button[aria-pressed="true"] {
      border-color: var(--gw-color-border-accent, Highlight);
      background: var(--gw-color-fill-accent-quiet, Highlight);
      color: var(--gw-color-text-strong, CanvasText);
    }

    [data-held-count] {
      min-width: 1.25rem;
      padding: 0 var(--gw-space-1, 0.25rem);
      border-radius: var(--gw-radius-pill, 999px);
      background: var(--gw-color-fill-accent-resting, Highlight);
      color: var(--gw-color-on-accent, HighlightText);
      font-size: var(--gw-font-size-xs, 0.75rem);
      font-weight: var(--gw-font-weight-strong, 600);
      text-align: center;
    }

    .drawer {
      display: none;
    }

    @media (max-width: 1000px) {
      .drawer.right {
        display: inline-flex;
        order: 1;
      }
    }

    @media (max-width: 640px) {
      .drawer.left {
        display: inline-flex;
      }

      /* The launchers take a row of their own, sharing it out, and wrap
         rather than run off a screen narrower still */
      nav {
        order: 2;
        flex-basis: 100%;
      }

      nav button {
        flex: 1 1 auto;
        padding: 0 var(--gw-space-2, 0.5rem);
      }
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

  override render() {
    const open = this.openConsumer.value;
    // A drawer is showing when it's open and no sheet covers it; its button
    // then closes it, since a phone has no Escape key to
    const showing = open?.sheet === undefined ? open?.drawer : undefined;

    return html`
      <button
        class="drawer left"
        type="button"
        aria-expanded=${showing === "left"}
        @click=${() =>
          showing === "left" ? open?.close() : open?.open("sessions")}
      >
        Coordinators
      </button>
      <h1>Upkeep</h1>
      <nav aria-label="Sheets">
        ${launchers.map(
          (area) =>
            html`<button
              type="button"
              data-sheet=${area.id}
              aria-pressed=${open?.sheet === area.id}
              @click=${() => open?.open(area.id)}
            >
              ${area.title}${
                area.id === "decisions"
                  ? html`<span data-held-count>${this.held.size}</span>`
                  : ""
              }
            </button>`,
        )}
      </nav>
      <button
        class="drawer right"
        type="button"
        aria-expanded=${showing === "right"}
        @click=${() =>
          showing === "right" ? open?.close() : open?.open("rail")}
      >
        Panel
      </button>
    `;
  }

  override updated() {
    this.dataset["remote"] = this.connection;
  }
}

customElements.define("upkeep-header", Header);
