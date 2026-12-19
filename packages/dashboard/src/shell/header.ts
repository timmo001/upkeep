/**
 * The page's header, `<upkeep-header>`: a button for each sheet the
 * registry marks as a launcher, Decisions carrying how many held items are
 * open, Search among them, and on narrow and phone screens the buttons that
 * open the coordinators' and the coordinator panel's drawers.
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
      align-items: center;
      gap: 0.5rem;
      padding: 0.25rem 0.75rem;
      min-width: 0;
      overflow-x: auto;
      border-block-end: 1px solid var(--gw-color-border, GrayText);
    }

    h1 {
      font-size: 1rem;
      margin: 0 auto 0 0;
    }

    .drawer {
      display: none;
    }

    @media (max-width: 1000px) {
      .drawer.right {
        display: inline-block;
      }
    }

    @media (max-width: 640px) {
      .drawer.left {
        display: inline-block;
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

    return html`
      <button
        class="drawer left"
        type="button"
        @click=${() => open?.open("sessions")}
      >
        Coordinators
      </button>
      <h1>Upkeep</h1>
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
                ? html` <span data-held-count>${this.held.size}</span>`
                : ""
            }
          </button>`,
      )}
      <button
        class="drawer right"
        type="button"
        @click=${() => open?.open("rail")}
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
