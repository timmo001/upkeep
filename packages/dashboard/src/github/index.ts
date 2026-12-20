/**
 * The GitHub panel, `<upkeep-github>`: the selected coordinator's Attention
 * rows, Core included. It loads `github.attention` on open and when the
 * coordinator changes, then applies `github.attentionChanges` one row at a
 * time by `url`, so a changed item updates one row and a cleared CI failure
 * removes one, and nothing refetches. The refresh button calls
 * `github.refreshAttention` and nothing else does: there's no timer. Rows
 * that ask him are marked and link to their item in Decisions, which holds
 * them; the panel never answers one itself. When GitHub is unavailable it says
 * so, with when to try again if it said, and keeps the rows it had.
 */
import { ContextConsumer } from "@lit/context";
import type { CoordinatorId, HeldId } from "@upkeep/api/ids";
import type { AttentionChange, AttentionItem } from "@upkeep/api/github/Schema";
import * as GitHub from "@upkeep/api/github/Service";
import * as Held from "@upkeep/api/held/Service";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { DateTime, Effect, Fiber, Stream } from "effect";
import { html, LitElement, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import {
  Clock,
  follow,
  type Following,
  panel,
  since,
  stop,
} from "../live/support.ts";
import {
  openContext,
  remoteContext,
  selectedContext,
} from "../shell/contexts.ts";
import type { Remote } from "../shell/remote.ts";
import { applyChange, linkOf, ordered } from "./apply.ts";

type Load = "loading" | "ready" | "unreachable";

interface Unavailable {
  readonly message: string;
  readonly retryAfter: string | undefined;
}

export class GitHubPanel extends LitElement {
  static override readonly properties = {
    items: { state: true },
    load: { state: true },
    refreshing: { state: true },
    unavailable: { state: true },
  };

  static override readonly styles = [panel];

  declare private items: ReadonlyArray<AttentionItem>;
  declare private load: Load;
  declare private refreshing: boolean;
  declare private unavailable: Unavailable | undefined;

  private following: Following | undefined;
  private generation = 0;
  private working: Fiber.Fiber<void> | undefined;
  private deciding: Fiber.Fiber<void> | undefined;
  private followed: { remote: Remote; coordinator: CoordinatorId } | undefined;

  private readonly remote = new ContextConsumer(this, {
    context: remoteContext,
    subscribe: true,
    callback: () => this.reopen(),
  });

  private readonly selected = new ContextConsumer(this, {
    context: selectedContext,
    subscribe: true,
    callback: () => this.reopen(),
  });

  private readonly open = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
  });

  constructor() {
    super();
    new Clock(this);
    this.items = [];
    this.load = "loading";
    this.refreshing = false;
    this.unavailable = undefined;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    stop(this.following);
    stop(this.working);
    stop(this.deciding);
    this.following = undefined;
    this.working = undefined;
    this.deciding = undefined;
    this.followed = undefined;
  }

  private reopen() {
    const remote = this.remote.value;
    const selected = this.selected.value;

    if (remote === undefined || selected === undefined) {
      stop(this.following);
      this.following = undefined;
      this.followed = undefined;
      this.load = "loading";

      return;
    }

    if (
      this.followed?.remote === remote &&
      this.followed.coordinator === selected.coordinator
    )
      return;

    stop(this.following);
    stop(this.working);
    stop(this.deciding);

    const generation = ++this.generation;

    this.followed = { remote, coordinator: selected.coordinator };
    this.dataset["epoch"] = String(Number(this.dataset["epoch"] ?? "0") + 1);
    this.items = [];
    this.load = "loading";
    this.refreshing = false;
    this.unavailable = undefined;
    this.following = follow(
      remote,
      this.watch(selected.coordinator, () => this.generation === generation),
      () => {
        if (this.generation === generation) this.load = "unreachable";
      },
    );
  }

  private watch(coordinator: CoordinatorId, current: () => boolean) {
    const loaded = (items: ReadonlyArray<AttentionItem>) => {
      if (!current()) return;

      this.items = ordered(items);
      this.load = "ready";
    };

    const changed = (change: AttentionChange) => {
      if (!current()) return;

      const next = applyChange(this.items, change);

      if (next !== this.items) this.items = next;
    };

    return Effect.gen(function* () {
      const github = yield* GitHub.Service;
      // Changes that land before the rows do are applied over them
      const early: Array<AttentionChange> = [];
      let listed = false;

      const following = yield* github.attentionChanges({ coordinator }).pipe(
        Stream.runForEach((change) =>
          Effect.sync(() => (listed ? changed(change) : early.push(change))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );

      loaded(yield* github.attention({ coordinator }));

      for (const change of early) changed(change);

      listed = true;

      yield* Fiber.join(following);
    });
  }

  private refresh() {
    const remote = this.remote.value;
    const selected = this.selected.value;

    if (remote === undefined || selected === undefined || this.refreshing)
      return;

    const { coordinator } = selected;
    const generation = this.generation;

    this.refreshing = true;
    this.unavailable = undefined;

    const done = (items: ReadonlyArray<AttentionItem>) => {
      if (this.generation !== generation) return;

      this.items = ordered(items);
      this.refreshing = false;
    };

    const failed = (unavailable: Unavailable | undefined) => {
      if (this.generation !== generation) return;

      this.unavailable = unavailable;
      this.refreshing = false;
    };

    this.working = remote.runFork(
      Effect.flatMap(GitHub.Service, (github) =>
        github.refreshAttention({ coordinator }),
      ).pipe(
        Effect.match({
          onSuccess: done,
          onFailure: (error) =>
            failed({
              message: error.message,
              retryAfter:
                error.retryAfter === undefined
                  ? undefined
                  : DateTime.toDate(error.retryAfter).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    }),
            }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            failed({
              message: "The server didn't answer.",
              retryAfter: undefined,
            }),
          ),
        ),
      ),
    );
  }

  /** Opens Decisions at the held item for a row that asks him, found when it's pressed. */
  private toDecisions(item: AttentionItem) {
    const remote = this.remote.value;
    const open = this.open.value;

    if (remote === undefined || open === undefined) return;

    const jump = (held: HeldId | undefined) =>
      open.open({
        area: "decisions",
        params: held === undefined ? {} : { held },
      });

    stop(this.deciding);

    this.deciding = remote.runFork(
      Effect.flatMap(Held.Service, (service) =>
        service.list({
          kinds: ["asks-you"],
          coordinator: item.coordinator,
          states: ["open"],
        }),
      ).pipe(
        Effect.map(
          (open) =>
            open.find(
              (held) =>
                held.about.repo === item.repo &&
                held.about.number === item.number,
            )?.id,
        ),
        Effect.catchCause(() => Effect.succeed(undefined)),
        Effect.flatMap((held) => Effect.sync(() => jump(held))),
      ),
    );
  }

  override render() {
    const now = Date.now();

    return html`
      <header>
        <h2>GitHub</h2>
        <gw-button
          appearance="outlined"
          variant="neutral"
          size="small"
          data-action="refresh"
          ?loading=${this.refreshing}
          @click=${() => this.refresh()}
          >Refresh</gw-button
        >
      </header>
      ${
        this.unavailable === undefined
          ? nothing
          : html`<gw-alert tone="warning" data-unavailable>
              GitHub isn't available:
              ${this.unavailable.message}${
                this.unavailable.retryAfter === undefined
                  ? ""
                  : html` Try again after ${this.unavailable.retryAfter}.`
              }
            </gw-alert>`
      }
      ${
        this.load === "unreachable"
          ? html`<gw-alert tone="warning" urgent
              >The server didn't answer. Trying again.</gw-alert
            >`
          : nothing
      }
      <div class="scroll">
        ${
          this.items.length === 0
            ? this.load === "loading"
              ? html`<gw-skeleton-lines
                  lines="4"
                  data-empty
                  aria-busy="true"
                ></gw-skeleton-lines>`
              : html`<gw-empty-state
                  data-empty
                  heading="Nothing needs attention"
                  >Pull requests and issues that need a look show
                  here.</gw-empty-state
                >`
            : html`<ul>
                ${repeat(
                  this.items,
                  (item) => item.url,
                  (item) =>
                    html`<li
                      class="item"
                      data-row=${item.url}
                      data-kind=${item.kind}
                      data-asks-you=${item.asksYou}
                      data-state=${item.state}
                      data-title=${item.title}
                      data-linked=${linkOf(item.url) !== undefined}
                    >
                      <div class="line">
                        <gw-chip
                          size="xs"
                          tone=${item.asksYou ? "important" : "neutral"}
                        >
                          ${item.asksYou ? "Asks you" : item.kind}
                        </gw-chip>
                        ${
                          linkOf(item.url) === undefined
                            ? html`<span class="grow">${item.title}</span>`
                            : html`<a
                                class="grow"
                                href=${item.url}
                                target="_blank"
                                rel="noreferrer"
                              >
                                ${item.title}
                              </a>`
                        }
                        <span class="quiet age"
                          >${since(DateTime.toEpochMillis(item.updatedAt), now)}</span
                        >
                      </div>
                      <div class="quiet">
                        ${item.repo}${item.number === undefined ? "" : `#${item.number}`},
                        ${item.state}
                      </div>
                      ${
                        item.asksYou
                          ? html`<div class="line">
                              <gw-button
                                appearance="outlined"
                                variant="neutral"
                                size="small"
                                data-action="decisions"
                                @click=${() => this.toDecisions(item)}
                                >Open in Decisions</gw-button
                              >
                            </div>`
                          : nothing
                      }
                    </li>`,
                )}
              </ul>`
        }
      </div>
    `;
  }

  override updated() {
    this.dataset["load"] = this.load;
  }
}

customElements.define("upkeep-github", GitHubPanel);
