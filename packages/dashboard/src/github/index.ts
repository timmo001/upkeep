/**
 * The GitHub tab, `<upkeep-github>`: the selected coordinator's Attention
 * rows, Core included (or with All every active coordinator's, as Runs and
 * checks and the Log do), as a tab of the full-width Activity sheet: the list on
 * the left with its filter bar (search, kind, repository, and only the ones
 * that ask him), and the picked item's detail on the right (a page of its
 * own on a narrow screen). It loads `github.attention` on open and when the
 * coordinator changes, then applies `github.attentionChanges` one row at a
 * time by `url`, so a changed item updates one row and a cleared CI failure
 * removes one, and nothing refetches. The refresh button calls
 * `github.refreshAttention` and nothing else does: there's no timer. A row
 * that asks him links to its item in Decisions, which holds it; the panel
 * never answers one itself. The detail also reads the repository's latest
 * checks, once for each repository picked. When GitHub is unavailable it says
 * so, with when to try again if it said, and keeps the rows it had.
 */
import { ContextConsumer } from "@lit/context";
import type { Check } from "@upkeep/api/checks/Schema";
import * as Checks from "@upkeep/api/checks/Service";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { CoordinatorId, HeldId, RepoSlug } from "@upkeep/api/ids";
import type { AttentionChange, AttentionItem } from "@upkeep/api/github/Schema";
import * as GitHub from "@upkeep/api/github/Service";
import * as Held from "@upkeep/api/held/Service";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { DateTime, Effect, Fiber, Stream } from "effect";
import { css, html, LitElement, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import {
  Clock,
  follow,
  type Following,
  memoised,
  since,
  stop,
} from "../live/support.ts";
import { valueOf } from "../search/sheet.ts";
import {
  openContext,
  remoteContext,
  selectedContext,
} from "../shell/contexts.ts";
import { MasterDetail, masterDetailStyles } from "../shell/master-detail.ts";
import type { Remote } from "../shell/remote.ts";
import { matchesQuery } from "../shell/search.ts";
import { applyChange, linkOf, merged } from "./apply.ts";

type Load = "loading" | "ready" | "unreachable";

interface Unavailable {
  readonly message: string;
  readonly retryAfter: string | undefined;
}

type RepoChecks =
  | { readonly kind: "loading"; readonly repo: RepoSlug }
  | {
      readonly kind: "shown";
      readonly repo: RepoSlug;
      readonly checks: ReadonlyArray<Check>;
    }
  | { readonly kind: "failed"; readonly repo: RepoSlug };

const everything = "all";

/** The coordinators whose rows show: the selected one, or with All every active one. */
const whose = (coordinator: CoordinatorId | undefined) =>
  coordinator === undefined
    ? Effect.flatMap(Coordinators.Service, (service) => service.list()).pipe(
        Effect.map((list) =>
          list
            .filter((found) => found.state === "active")
            .map((found) => found.id),
        ),
      )
    : Effect.succeed([coordinator]);

const checkTone = {
  running: "info",
  passed: "success",
  failed: "danger",
} as const;

const refOf = (item: AttentionItem) =>
  `${item.repo}${item.number === undefined ? "" : `#${item.number}`}`;

export class GitHubPanel extends LitElement {
  static override readonly properties = {
    items: { state: true },
    load: { state: true },
    refreshing: { state: true },
    unavailable: { state: true },
    query: { state: true },
    kind: { state: true },
    repo: { state: true },
    asking: { state: true },
    checks: { state: true },
    everyone: { state: true },
  };

  static override readonly styles = [
    masterDetailStyles,
    css`
      .item {
        grid-template-columns: minmax(0, 1fr) auto;
        grid-template-areas:
          "title state"
          "meta meta";
      }

      @container (width >= 34rem) {
        .item {
          grid-template-columns: minmax(10rem, 1.6fr) minmax(6rem, 1fr) 6rem;
          grid-template-areas: "title ref state";
        }
      }

      .item .open {
        grid-area: title;
      }

      .item .ref {
        display: none;
        grid-area: ref;
      }

      .item .state {
        grid-area: state;
        text-align: end;
      }

      .item .meta {
        grid-area: meta;
        padding-block-end: var(--gw-space-1);
      }

      @container (width >= 34rem) {
        .item .ref {
          display: block;
        }

        .item .meta {
          display: none;
        }
      }

      .banner {
        margin: var(--gw-space-2) var(--gw-space-3);
      }

      .facts {
        display: grid;
        grid-template-columns: max-content minmax(0, 1fr);
        gap: var(--gw-space-1) var(--gw-space-3);
        margin: 0;
      }

      .facts dt {
        color: var(--gw-color-text-secondary);
      }

      .facts dd {
        margin: 0;
        overflow-wrap: anywhere;
      }

      .checks li {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
        overflow-wrap: anywhere;
      }

      a {
        color: var(--gw-color-text-link, var(--gw-color-accent));
      }
    `,
  ];

  declare private items: ReadonlyArray<AttentionItem>;
  declare private load: Load;
  declare private refreshing: boolean;
  declare private unavailable: Unavailable | undefined;
  declare private query: string;
  declare private kind: string | undefined;
  declare private repo: string | undefined;
  declare private asking: boolean;
  declare private checks: RepoChecks | undefined;
  /** Every coordinator's rows, not only the selected one's. */
  declare private everyone: boolean;

  private following: Following | undefined;
  private generation = 0;
  private working: Fiber.Fiber<void> | undefined;
  private deciding: Fiber.Fiber<void> | undefined;
  private reading: Fiber.Fiber<void> | undefined;
  private followed:
    { remote: Remote; scope: CoordinatorId | undefined } | undefined;

  private readonly md = new MasterDetail<string>(this, {
    sheet: undefined,
    param: "item",
    widthKey: "upkeep.github.list.width",
    decode: (raw) => (raw === null || raw === "" ? undefined : raw),
  });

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

  /** The rows under the filters, and the kinds and repositories the filter bar offers. */
  private readonly view = memoised(
    (
      items: ReadonlyArray<AttentionItem>,
      query: string,
      kind: string | undefined,
      repo: string | undefined,
      asking: boolean,
    ) => ({
      kinds: [...new Set(items.map((item) => item.kind))].toSorted(),
      repos: [...new Set(items.map((item) => item.repo))].toSorted(),
      shown: items.filter(
        (item) =>
          matchesQuery(`${item.title} ${refOf(item)} ${item.state}`, query) &&
          (kind === undefined || item.kind === kind) &&
          (repo === undefined || item.repo === repo) &&
          (!asking || item.asksYou),
      ),
    }),
  );

  constructor() {
    super();
    new Clock(this);
    this.items = [];
    this.load = "loading";
    this.refreshing = false;
    this.unavailable = undefined;
    this.query = "";
    this.kind = undefined;
    this.repo = undefined;
    this.asking = false;
    this.checks = undefined;
    this.everyone = false;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    stop(this.following);
    stop(this.working);
    stop(this.deciding);
    stop(this.reading);
    this.following = undefined;
    this.working = undefined;
    this.deciding = undefined;
    this.reading = undefined;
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

    const scope = this.everyone ? undefined : selected.coordinator;

    if (this.followed?.remote === remote && this.followed.scope === scope)
      return;

    stop(this.following);
    stop(this.working);
    stop(this.deciding);

    const generation = ++this.generation;

    this.followed = { remote, scope };
    this.dataset["epoch"] = String(Number(this.dataset["epoch"] ?? "0") + 1);
    this.items = [];
    this.load = "loading";
    this.refreshing = false;
    this.unavailable = undefined;
    this.following = follow(
      remote,
      this.watch(scope, () => this.generation === generation),
      () => {
        if (this.generation === generation) this.load = "unreachable";
      },
    );
  }

  private watch(
    coordinator: CoordinatorId | undefined,
    current: () => boolean,
  ) {
    const loaded = (items: ReadonlyArray<AttentionItem>) => {
      if (!current()) return;

      this.items = merged([...this.items, ...items]);
      this.load = "ready";
    };

    const changed = (change: AttentionChange) => {
      if (!current()) return;

      const next = applyChange(this.items, change);

      if (next !== this.items) this.items = next;
    };

    const one = (github: GitHub.Interface, whose: CoordinatorId) =>
      Effect.gen(function* () {
        // Changes that land before the rows do are applied over them
        const early: Array<AttentionChange> = [];
        let listed = false;

        const following = yield* github
          .attentionChanges({ coordinator: whose })
          .pipe(
            Stream.runForEach((change) =>
              Effect.sync(() =>
                listed ? changed(change) : early.push(change),
              ),
            ),
            Effect.forkScoped({ startImmediately: true }),
          );

        loaded(yield* github.attention({ coordinator: whose }));

        for (const change of early) changed(change);

        listed = true;

        yield* Fiber.join(following);
      });

    return Effect.gen(function* () {
      const github = yield* GitHub.Service;
      const everyone = yield* whose(coordinator);

      if (everyone.length === 0) loaded([]);

      yield* Effect.forEach(everyone, (whose) => one(github, whose), {
        concurrency: "unbounded",
        discard: true,
      });
    });
  }

  private refresh() {
    const remote = this.remote.value;
    const selected = this.selected.value;

    if (remote === undefined || selected === undefined || this.refreshing)
      return;

    const coordinator = this.everyone ? undefined : selected.coordinator;
    const generation = this.generation;

    this.refreshing = true;
    this.unavailable = undefined;

    const done = (items: ReadonlyArray<AttentionItem>) => {
      if (this.generation !== generation) return;

      this.items = merged(items);
      this.refreshing = false;
    };

    const failed = (unavailable: Unavailable | undefined) => {
      if (this.generation !== generation) return;

      this.unavailable = unavailable;
      this.refreshing = false;
    };

    this.working = remote.runFork(
      Effect.gen(function* () {
        const github = yield* GitHub.Service;

        const lists = yield* Effect.forEach(
          yield* whose(coordinator),
          (whose) => github.refreshAttention({ coordinator: whose }),
          { concurrency: "unbounded" },
        );

        return lists.flat();
      }).pipe(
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

  /** The repository's latest checks, read once for each repository picked. */
  private follows(repo: RepoSlug | undefined) {
    const remote = this.remote.value;

    if (remote === undefined || this.checks?.repo === repo) return;

    stop(this.reading);
    this.reading = undefined;

    if (repo === undefined) {
      this.checks = undefined;

      return;
    }

    this.checks = { kind: "loading", repo };

    this.reading = remote.runFork(
      Effect.flatMap(Checks.Service, (service) =>
        service.list({ repo, limit: 8 }),
      ).pipe(
        Effect.match({
          onSuccess: (checks) => {
            this.checks = { kind: "shown", repo, checks };
          },
          onFailure: () => {
            this.checks = { kind: "failed", repo };
          },
        }),
        Effect.catchCause(() =>
          Effect.sync(() => {
            this.checks = { kind: "failed", repo };
          }),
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

  private row(item: AttentionItem, now: number, tabbable: boolean) {
    const picked = this.md.selected === item.url;

    return html`<li
      class="item"
      data-row=${item.url}
      data-kind=${item.kind}
      data-asks-you=${item.asksYou}
      data-state=${item.state}
      data-title=${item.title}
      data-linked=${linkOf(item.url) !== undefined}
      aria-current=${picked ? "true" : nothing}
      @click=${() => this.md.pick(item.url)}
    >
      <button
        type="button"
        class="open"
        data-open=${item.url}
        tabindex=${tabbable ? 0 : -1}
      >
        <gw-chip size="xs" tone=${item.asksYou ? "important" : "neutral"}>
          ${item.asksYou ? "Asks you" : item.kind}
        </gw-chip>
        <span class="quiet"
          >${since(DateTime.toEpochMillis(item.updatedAt), now)}</span
        >
        <span class="title">${item.title}</span>
      </button>
      <span class="quiet ref">${refOf(item)}</span>
      <span class="quiet state">${item.state}</span>
      <span class="quiet meta">${refOf(item)}, ${item.state}</span>
    </li>`;
  }

  private bar(view: ReturnType<typeof this.view>) {
    return html`<div class="bar" role="group" aria-label="GitHub filters">
      <gw-input
        type="search"
        size="small"
        label="Search"
        label-hidden
        placeholder="Search"
        data-filter="query"
        .value=${this.query}
        @input=${(event: Event) => {
          this.query = valueOf(event);
        }}
      ></gw-input>
      <gw-segmented
        size="small"
        label="Coordinators"
        data-scope
        .value=${this.everyone ? "all" : "this"}
        .options=${[
          { value: "this", label: "This one" },
          { value: "all", label: "All" },
        ]}
        @change=${(event: Event) => {
          this.everyone = valueOf(event) === "all";
          this.reopen();
        }}
      ></gw-segmented>
      <gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        toggle
        data-filter-asks
        ?pressed=${this.asking}
        @click=${() => {
          this.asking = !this.asking;
        }}
        >Asks you</gw-button
      >
      <gw-select
        size="small"
        label="Kind"
        label-hidden
        data-filter="kind"
        .value=${this.kind ?? everything}
        .options=${[
          { value: everything, label: "Any kind" },
          ...view.kinds.map((kind) => ({ value: kind, label: kind })),
        ]}
        @change=${(event: Event) => {
          this.kind = view.kinds.find((kind) => kind === valueOf(event));
        }}
      ></gw-select>
      <gw-select
        size="small"
        label="Repo"
        label-hidden
        data-filter="repo"
        .value=${this.repo ?? everything}
        .options=${[
          { value: everything, label: "Any repo" },
          ...view.repos.map((repo) => ({ value: repo, label: repo })),
        ]}
        @change=${(event: Event) => {
          this.repo = view.repos.find((repo) => repo === valueOf(event));
        }}
      ></gw-select>
      <gw-button
        appearance="outlined"
        variant="neutral"
        size="small"
        data-action="refresh"
        ?loading=${this.refreshing}
        @click=${() => this.refresh()}
        >Refresh</gw-button
      >
    </div>`;
  }

  private checksView() {
    const found = this.checks;

    if (found === undefined) return nothing;

    return html`<section data-checks=${found.kind}>
      <h3>Latest checks on ${found.repo}</h3>
      ${
        found.kind === "loading"
          ? html`<gw-skeleton-lines
              lines="2"
              aria-busy="true"
            ></gw-skeleton-lines>`
          : found.kind === "failed"
            ? html`<gw-alert tone="danger"
                >The server didn't answer for the checks.</gw-alert
              >`
            : found.checks.length === 0
              ? html`<p class="quiet">No checks for this repository yet.</p>`
              : html`<ul class="checks">
                  ${found.checks.map(
                    (check) =>
                      html`<li data-check=${check.id}>
                        <gw-chip size="xs" tone=${checkTone[check.state]}
                          >${check.state}</gw-chip
                        >
                        <strong>${check.name}</strong>
                        <span class="quiet mono"
                          >${check.commit.slice(0, 7)}</span
                        >
                        <span class="quiet"
                          >${since(
                            DateTime.toEpochMillis(
                              check.endedAt ?? check.startedAt,
                            ),
                            Date.now(),
                          )}
                          ago</span
                        >
                        ${
                          check.summary === ""
                            ? nothing
                            : html`<span class="quiet">${check.summary}</span>`
                        }
                      </li>`,
                  )}
                </ul>`
      }
    </section>`;
  }

  private detailView(item: AttentionItem, now: number) {
    const link = linkOf(item.url);

    return html`<div
      class="details"
      data-detail=${item.url}
      data-row=${`detail:${item.url}`}
    >
      <div class="page-title">
        ${this.md.backButton("Back to the list")}
        <h2>${item.title}</h2>
        <gw-chip size="small" tone=${item.asksYou ? "important" : "neutral"}
          >${item.asksYou ? "Asks you" : item.kind}</gw-chip
        >
      </div>
      <dl class="facts">
        <dt>On</dt>
        <dd>${refOf(item)}</dd>
        <dt>Kind</dt>
        <dd>${item.kind}</dd>
        <dt>State</dt>
        <dd>${item.state}</dd>
        <dt>Updated</dt>
        <dd>
          ${since(DateTime.toEpochMillis(item.updatedAt), now)} ago ·
          ${DateTime.toDate(item.updatedAt).toLocaleString()}
        </dd>
        <dt>Coordinator</dt>
        <dd>${item.coordinator}</dd>
      </dl>
      <div class="actions">
        ${
          link === undefined
            ? nothing
            : html`<a
                data-action="github"
                href=${link}
                target="_blank"
                rel="noreferrer"
                >Open on GitHub</a
              >`
        }
        ${
          item.asksYou
            ? html`<gw-button
                appearance="outlined"
                variant="neutral"
                size="small"
                data-action="decisions"
                @click=${() => this.toDecisions(item)}
                >Open in Decisions</gw-button
              >`
            : nothing
        }
      </div>
      ${this.checksView()}
    </div>`;
  }

  override render() {
    const now = Date.now();

    const view = this.view(
      this.items,
      this.query,
      this.kind,
      this.repo,
      this.asking,
    );

    const key = this.md.selected;

    const item =
      key === undefined
        ? undefined
        : this.items.find((found) => found.url === key);

    this.md.stops = view.shown.map((each) => each.url);

    const tabbable = this.md.tabbable();

    const list = html`${this.bar(view)}
      ${
        this.unavailable === undefined
          ? nothing
          : html`<gw-alert class="banner" tone="warning" data-unavailable>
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
          ? html`<gw-alert class="banner" tone="warning" urgent
              >The server didn't answer. Trying again.</gw-alert
            >`
          : nothing
      }
      <div class="scroll">
        ${
          view.shown.length === 0
            ? this.load === "loading"
              ? html`<gw-skeleton-lines
                  lines="4"
                  data-empty
                  aria-busy="true"
                ></gw-skeleton-lines>`
              : html`<gw-empty-state
                  class="empty"
                  data-empty
                  heading=${
                    this.items.length === 0
                      ? "Nothing needs attention"
                      : "Nothing matches"
                  }
                  >${
                    this.items.length === 0
                      ? "Pull requests and issues that need a look show here."
                      : "Change the search or the filters."
                  }</gw-empty-state
                >`
            : html`<ul>
                ${repeat(
                  view.shown,
                  (each) => each.url,
                  (each) => this.row(each, now, each.url === tabbable),
                )}
              </ul>`
        }
      </div>`;

    const detail =
      key === undefined
        ? html`<gw-empty-state
            class="empty"
            heading="Pick an item"
            data-empty="detail"
            >Its checks and where to answer it show here.</gw-empty-state
          >`
        : item === undefined
          ? this.load === "ready"
            ? html`<div class="details">
                <div class="page-title">
                  ${this.md.backButton("Back to the list")}
                </div>
                <gw-empty-state
                  class="empty"
                  heading="That item isn't there"
                  data-empty="missing"
                  >It was cleared, or belongs to another
                  coordinator.</gw-empty-state
                >
              </div>`
            : html`<gw-skeleton-lines
                lines="4"
                aria-busy="true"
              ></gw-skeleton-lines>`
          : this.detailView(item, now);

    return this.md.render(list, detail);
  }

  override updated() {
    this.dataset["load"] = this.load;
    this.dataset["query"] = this.query;
    this.dataset["kind"] = this.kind ?? "";
    this.dataset["repo"] = this.repo ?? "";
    this.dataset["asking"] = String(this.asking);
    this.dataset["everyone"] = String(this.everyone);
    this.follows(
      this.items.find((found) => found.url === this.md.selected)?.repo,
    );
  }
}

customElements.define("upkeep-github", GitHubPanel);
