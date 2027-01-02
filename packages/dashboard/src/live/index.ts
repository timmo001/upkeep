/**
 * Now, `<upkeep-live>`: every running session, run and check, as a tab of the
 * wide Activity sheet: the list on the left with its filter bar, and
 * the picked row's detail on the right (a page of its own on a narrow screen).
 * It loads `live.snapshot` on first paint (and after a reconnect), then
 * applies `live.changes` one item at a time, so an upsert changes one row and
 * a removal drops one, and nothing refetches. The coordinator scope is the
 * selected coordinator (or all of them, or one piece of work Work opened it
 * at) and is sent to the server, so changing it reopens the stream with the
 * new filter rather than filtering a firehose here; the search and the kind
 * chips filter what the stream sent, with how many each chip would show.
 * Picking a row (or a jump with its `key`) reads its detail once from
 * `live.explain`: why it is running and the chain above it, and for a run its
 * steps from `runs.get`. Checks show how fresh the last run of the same check
 * is, read from `checks.list` once, and outside work time the head of the
 * list says runs are held for it, from `runs.workTime`.
 */
import { ContextConsumer } from "@lit/context";
import type { Check } from "@upkeep/api/checks/Schema";
import * as Checks from "@upkeep/api/checks/Service";
import type { WorkId } from "@upkeep/api/ids";
import {
  type Explained,
  type LiveChange,
  type LiveFilter,
  LiveItem,
} from "@upkeep/api/live/Schema";
import * as Live from "@upkeep/api/live/Service";
import type { Machine } from "@upkeep/api/machines/Schema";
import type { Run, WorkTimeStatus } from "@upkeep/api/runs/Schema";
import * as Runs from "@upkeep/api/runs/Service";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-divider.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { DateTime, Effect, Fiber, Stream } from "effect";
import { css, html, LitElement, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { phChatCircle, phStack } from "../icons.ts";
import {
  moreButton,
  moreStyles,
  type RowAction,
  RowMenu,
} from "../row-menu.ts";
import { valueOf } from "../search/sheet.ts";
import {
  openContext,
  remoteContext,
  selectedContext,
} from "../shell/contexts.ts";
import { stateWords } from "../sessions/nav.ts";
import { PickedRow, pickedRowStyles } from "../shell/picked-row.ts";
import { movingContext } from "../shell/moves.ts";
import { type Names, namesOf } from "../sessions/moves.ts";
import type { Remote } from "../shell/remote.ts";
import { withMark } from "../shell/mark-element.ts";
import { markFor, marksContext } from "../shell/marks.ts";
import { countBy, matchesQuery } from "../shell/search.ts";
import { applyChange, keyOf } from "./apply.ts";
import {
  Clock,
  follow,
  type Following,
  memoised,
  since,
  stop,
} from "./support.ts";

type Load = "loading" | "ready" | "unreachable";

type Detail =
  | { readonly kind: "loading"; readonly key: string }
  | {
      readonly kind: "shown";
      readonly key: string;
      readonly explained: Explained;
      readonly run: Run | undefined;
    }
  | { readonly kind: "gone"; readonly key: string }
  | { readonly kind: "failed"; readonly key: string };

interface Row {
  readonly item: LiveItem;
  readonly key: string;
  readonly kind: string;
  readonly label: string;
  readonly detail: string;
  /** What the search looks in. */
  readonly text: string;
}

const kinds = ["Session", "Run", "Check"] as const;

const noMachines: ReadonlyArray<Machine> = [];

const day = 24 * 60 * 60 * 1000;

/** A kind's tag colour: which sort of thing the row is, never how it's going. */
const toneOf = (kind: string) => {
  switch (kind) {
    case "Run":
      return "info";
    case "Session":
      return "accent";
    default:
      return "neutral";
  }
};

/** The machine a row is on; a waiting start's names one only to hold its place. */
const machineOf = (item: LiveItem) =>
  LiveItem.guards.Session(item) && item.queued === true
    ? undefined
    : item.machine;

/** What a row is called on the page. */
const describe = (item: LiveItem) =>
  LiveItem.match(item, {
    Session: (found) => ({
      kind: "Session",
      label: found.title === "" ? found.role : found.title,
      detail: `${found.role}, ${stateWords(found)}`,
    }),
    Run: (found) => ({
      kind: "Run",
      label: found.automation,
      detail: [found.step, found.repo]
        .filter((part) => part !== undefined)
        .join(" on "),
    }),
    Check: (found) => ({
      kind: "Check",
      label: found.name,
      detail: found.repo,
    }),
  });

/**
 * How fresh the last finished run of the same check is: the newest check of
 * the same repository and name that has ended, and whether it passed within
 * a day, so it reads as fresh, not as something to run again.
 */
const freshness = (
  checks: ReadonlyArray<Check>,
  item: LiveItem,
  now: number,
) => {
  if (!LiveItem.guards.Check(item)) return undefined;

  const last = checks
    .filter(
      (check) =>
        check.repo === item.repo &&
        check.name === item.name &&
        check.endedAt !== undefined,
    )
    .toSorted(
      (a, b) =>
        DateTime.toEpochMillis(b.endedAt ?? b.startedAt) -
        DateTime.toEpochMillis(a.endedAt ?? a.startedAt),
    )[0];

  if (last === undefined) return { state: "never", text: "never finished" };

  const ended = DateTime.toEpochMillis(last.endedAt ?? last.startedAt);

  return last.state === "passed" && now - ended <= day
    ? { state: "fresh", text: `fresh, passed ${since(ended, now)} ago` }
    : { state: last.state, text: `${last.state} ${since(ended, now)} ago` };
};

export class LivePanel extends LitElement {
  static override readonly properties = {
    items: { state: true },
    load: { state: true },
    detail: { state: true },
    checks: { state: true },
    workTime: { state: true },
    everyone: { state: true },
    workCleared: { state: true },
    query: { state: true },
    picked: { state: true },
  };

  static override readonly styles = [
    pickedRowStyles,
    moreStyles,
    css`
      .item {
        grid-template-columns: minmax(0, 1fr) auto minmax(1.75rem, auto);
        grid-template-areas:
          "title coordinator more"
          "meta meta more";
      }

      @container (width >= 34rem) {
        .item {
          grid-template-columns:
            minmax(10rem, 1.4fr) minmax(6rem, 2fr) minmax(4rem, 7rem)
            minmax(1.75rem, auto);
          grid-template-areas: "title why coordinator more";
        }
      }

      .item > [data-menu-trigger] {
        grid-area: more;
      }

      .item .open {
        grid-area: title;
      }

      .item .why {
        display: none;
        grid-area: why;
      }

      .item .coordinator {
        grid-area: coordinator;
      }

      .item .meta {
        grid-area: meta;
        padding-block-end: var(--gw-space-1);
      }

      @container (width >= 34rem) {
        .item .why {
          display: block;
        }

        .item .meta {
          display: none;
        }
      }

      .banner {
        margin: var(--gw-space-2) var(--gw-space-3);
      }

      .scope {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
        padding: var(--gw-space-1) var(--gw-space-3);
      }

      .chain li {
        display: grid;
        gap: var(--gw-space-1);
        overflow-wrap: anywhere;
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

      .steps li[data-current] {
        font-weight: var(--gw-font-weight-strong);
      }
    `,
  ];

  declare private items: ReadonlyArray<LiveItem>;
  declare private load: Load;
  declare private detail: Detail | undefined;
  declare private checks: ReadonlyArray<Check>;
  declare private workTime: WorkTimeStatus | undefined;
  declare private everyone: boolean;
  declare private workCleared: boolean;
  declare private query: string;
  declare private picked: ReadonlyArray<string>;

  private following: Following | undefined;
  private generation = 0;
  private loading: Fiber.Fiber<void> | undefined;
  private explaining: Fiber.Fiber<void> | undefined;
  private followed: { remote: Remote; filter: string } | undefined;
  private staticFor: Remote | undefined;
  private seenTarget: unknown;
  /** The key whose detail is read or shown. */
  private explainedKey: string | undefined;

  private readonly picks = new PickedRow<string>(this, {
    sheet: undefined,
    param: "live",
    widthKey: "upkeep.live.list.width",
    listLabel: "Runs and checks",
    detailLabel: "Run or check",
    decode: (raw) => (raw === null || raw === "" ? undefined : raw),
  });

  private readonly marks = new ContextConsumer(this, {
    context: marksContext,
    subscribe: true,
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
    callback: () => this.reopen(),
  });

  private readonly moving = new ContextConsumer(this, {
    context: movingContext,
    subscribe: true,
  });

  /** The machines' names, one slot memoised on the machines list. */
  private readonly namesFor = memoised(namesOf);

  private names() {
    return this.namesFor(this.moving.value?.machines ?? noMachines);
  }

  /** What a machine is called: its name when it has one, else its id. */
  private machineName(machine: string) {
    return this.names().get(machine) ?? machine;
  }

  private readonly described = memoised(
    (items: ReadonlyArray<LiveItem>, names: Names): ReadonlyArray<Row> =>
      items.map((item) => {
        const named = describe(item);

        return {
          item,
          key: keyOf(item),
          ...named,
          text: [
            named.label,
            named.detail,
            item.why,
            item.coordinator,
            item.work,
            item.machine,
            item.machine === undefined ? undefined : names.get(item.machine),
          ]
            .filter((part) => part !== undefined)
            .join(" "),
        };
      }),
  );

  /** The rows under the search and the kind chips, and how many each chip would show. */
  private readonly view = memoised(
    (
      rows: ReadonlyArray<Row>,
      query: string,
      chosen: ReadonlyArray<string>,
    ) => {
      const matching = rows.filter((row) => matchesQuery(row.text, query));

      return {
        counts: countBy(matching, (row) => row.kind),
        shown:
          chosen.length === 0
            ? matching
            : matching.filter((row) => chosen.includes(row.kind)),
      };
    },
  );

  constructor() {
    super();
    new Clock(this);
    this.items = [];
    this.load = "loading";
    this.detail = undefined;
    this.checks = [];
    this.workTime = undefined;
    this.everyone = false;
    this.workCleared = false;
    this.query = "";
    this.picked = [];
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    stop(this.following);
    stop(this.loading);
    stop(this.explaining);
    this.following = undefined;
    this.loading = undefined;
    this.explaining = undefined;
    this.followed = undefined;
    this.staticFor = undefined;
    this.explainedKey = undefined;
  }

  /** The work Work opened the panel at, until it's cleared. */
  private work(): WorkId | undefined {
    const target = this.open.value?.target;

    return target?.area === "live" && !this.workCleared
      ? target.params.work
      : undefined;
  }

  private filter(): LiveFilter {
    const selected = this.selected.value;
    const work = this.work();

    return {
      ...(!this.everyone &&
        selected !== undefined && { coordinator: selected.coordinator }),
      ...(work !== undefined && { work }),
    };
  }

  private reopen() {
    const remote = this.remote.value;
    const target = this.open.value?.target;

    // A new jump here starts from its own work again, and picks its row; one
    // that arrives before the remote does is taken up once it has
    if (target !== this.seenTarget) {
      this.seenTarget = target;
      this.workCleared = false;

      if (target?.area === "live" && target.params.key !== undefined)
        this.picks.pick(target.params.key);
    }

    if (remote === undefined) {
      stop(this.following);
      this.following = undefined;
      this.followed = undefined;
      this.explainedKey = undefined;
      this.load = "loading";

      return;
    }

    if (this.staticFor !== remote) {
      this.staticFor = remote;
      this.explainedKey = undefined;
      this.loadStatic(remote);
    }

    const filter = this.filter();
    const same = JSON.stringify(filter);

    if (this.followed?.remote === remote && this.followed.filter === same)
      return;

    stop(this.following);
    const generation = ++this.generation;

    this.followed = { remote, filter: same };
    this.dataset["epoch"] = String(Number(this.dataset["epoch"] ?? "0") + 1);
    this.items = [];
    this.load = "loading";
    this.following = follow(
      remote,
      this.watch(filter, () => this.generation === generation),
      () => {
        if (this.generation === generation) this.load = "unreachable";
      },
    );
  }

  private watch(filter: LiveFilter, current: () => boolean) {
    const loaded = (items: ReadonlyArray<LiveItem>) => {
      if (!current()) return;

      this.items = items;
      this.load = "ready";
    };

    const changed = (change: LiveChange) => {
      if (!current()) return;

      const next = applyChange(this.items, change);

      if (next !== this.items) this.items = next;
    };

    return Effect.gen(function* () {
      const live = yield* Live.Service;
      // Changes that land before the snapshot does are applied over it
      const early: Array<LiveChange> = [];
      let listed = false;

      const following = yield* live.changes(filter).pipe(
        Stream.runForEach((change) =>
          Effect.sync(() => (listed ? changed(change) : early.push(change))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );

      loaded(yield* live.snapshot(filter));

      for (const change of early) changed(change);

      listed = true;

      yield* Fiber.join(following);
    });
  }

  /** The checks' freshness and the work-time hours, read once when the panel opens. */
  private loadStatic(remote: Remote) {
    stop(this.loading);

    const store = (checks: ReadonlyArray<Check>, workTime: WorkTimeStatus) => {
      this.checks = checks;
      this.workTime = workTime;
    };

    this.loading = remote.runFork(
      Effect.gen(function* () {
        const [checks, workTime] = yield* Effect.all([
          Effect.flatMap(Checks.Service, (service) =>
            service.list({ limit: 200 }),
          ),
          Effect.flatMap(Runs.Service, (service) => service.workTime()),
        ]);

        store(checks, workTime);
      }).pipe(Effect.ignore),
    );
  }

  /** Reads the picked row's detail: why it runs and the chain above it, and a run's steps. */
  private explain(key: string) {
    const remote = this.remote.value;

    stop(this.explaining);
    this.explaining = undefined;

    if (remote === undefined) return;

    this.detail = { kind: "loading", key };

    const show = (detail: Detail) => {
      this.detail = detail;
    };

    this.explaining = remote.runFork(
      Effect.gen(function* () {
        const explained = yield* Effect.flatMap(Live.Service, (live) =>
          live.explain({ key }),
        );

        const item = explained.item;

        const run = LiveItem.guards.Run(item)
          ? yield* Effect.flatMap(Runs.Service, (runs) =>
              runs.get({ run: item.run }),
            ).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
          : undefined;

        return { explained, run };
      }).pipe(
        Effect.match({
          onSuccess: ({ explained, run }) =>
            show({ kind: "shown", key, explained, run }),
          onFailure: () => show({ kind: "gone", key }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() => show({ kind: "failed", key })),
        ),
      ),
    );
  }

  /** What the detail shows follows the picked row: read when it is picked, dropped when it is left. */
  private follows(picked: string | undefined) {
    if (this.explainedKey === picked || this.remote.value === undefined) return;

    this.explainedKey = picked;

    if (picked === undefined) {
      stop(this.explaining);
      this.explaining = undefined;
      this.detail = undefined;
    } else this.explain(picked);
  }

  private row(each: Row, now: number, tabbable: boolean) {
    const { item } = each;
    const fresh = freshness(this.checks, item, now);
    const picked = this.picks.selected === each.key;
    const machine = machineOf(item);

    return html`<li
      class="item"
      data-row=${each.key}
      data-kind=${each.kind}
      data-coordinator=${item.coordinator}
      data-why=${item.why}
      data-until=${item.until ?? ""}
      data-work=${item.work ?? ""}
      data-machine=${item.machine ?? ""}
      data-fresh=${fresh?.state ?? ""}
      aria-current=${picked ? "true" : nothing}
      @click=${() => this.picks.pick(each.key)}
    >
      <button
        type="button"
        class="open"
        data-open=${each.key}
        data-explain
        tabindex=${tabbable ? 0 : -1}
      >
        <gw-chip size="xs" tone=${toneOf(each.kind)}>${each.kind}</gw-chip>
        <span class="quiet"
          >${since(DateTime.toEpochMillis(item.since), now)}</span
        >
        <span class="title">${each.label}</span>
      </button>
      <span class="quiet why">${item.why}</span>
      <span class="quiet coordinator"
        >${
          // On one coordinator's rows every mark would be the same
          this.everyone
            ? withMark(
                markFor(this.marks.value, item.coordinator, item.coordinator),
                item.coordinator,
              )
            : item.coordinator
        }</span
      >
      <span class="quiet meta"
        >${[
          item.why,
          each.detail,
          item.work,
          machine === undefined ? undefined : this.machineName(machine),
        ]
          .filter((part) => part !== undefined && part !== "")
          .join(" · ")}</span
      >
      ${this.actionsFor(item).length === 0 ? nothing : moreButton}
    </li>`;
  }

  /** What a row can do: its detail's buttons and its menu's entries. */
  private actionsFor(item: LiveItem): ReadonlyArray<RowAction> {
    const { work, coordinator } = item;
    const actions: Array<RowAction> = [];

    if (work !== undefined)
      actions.push({
        value: "work",
        label: "Open the work",
        icon: phStack,
        run: () => this.open.value?.open({ area: "work", params: { work } }),
      });

    if (LiveItem.guards.Session(item))
      actions.push({
        value: "chat",
        label: "Open chat",
        icon: phChatCircle,
        run: () => {
          this.selected.value?.select(coordinator);
          this.selected.value?.selectSession(item.session);
          this.open.value?.open("chat");
        },
      });

    return actions;
  }

  private readonly rowMenu = new RowMenu((row) => {
    const key = row.getAttribute("data-row");

    const found = this.described(this.items, this.names()).find(
      (each) => each.key === key,
    );

    const actions = found === undefined ? [] : this.actionsFor(found.item);

    return found === undefined || actions.length === 0
      ? undefined
      : { name: found.label, actions };
  });

  private bar(counts: ReadonlyMap<string, number>) {
    return html`<div
      class="bar"
      role="group"
      aria-label="Runs and checks filters"
    >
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
      ${kinds.map(
        (kind) =>
          html`<gw-button
            size="small"
            appearance="outlined"
            variant="neutral"
            toggle
            data-filter-kind=${kind}
            ?pressed=${this.picked.includes(kind)}
            @click=${() => {
              this.picked = this.picked.includes(kind)
                ? this.picked.filter((each) => each !== kind)
                : kinds.filter(
                    (each) => each === kind || this.picked.includes(each),
                  );
            }}
            >${kind} ${counts.get(kind) ?? 0}</gw-button
          >`,
      )}
    </div>`;
  }

  private chain(items: ReadonlyArray<LiveItem>, now: number) {
    return html`<section data-chain>
      <h3>Why it's running</h3>
      <ul class="chain">
        ${items.map(
          (item, index) =>
            html`<li data-link=${keyOf(item)}>
              ${index === 0 ? nothing : html`<gw-divider></gw-divider>`}
              <div class="line">
                <strong>${describe(item).label}</strong>
                <span class="quiet"
                  >${withMark(
                    markFor(
                      this.marks.value,
                      item.coordinator,
                      item.coordinator,
                    ),
                    item.coordinator,
                  )}</span
                >
              </div>
              <div>${item.why}</div>
              ${
                item.until === undefined
                  ? nothing
                  : html`<div class="quiet">${item.until}</div>`
              }
              <div class="quiet">
                since ${since(DateTime.toEpochMillis(item.since), now)}
              </div>
            </li>`,
        )}
      </ul>
    </section>`;
  }

  private steps(run: Run) {
    return html`<section data-steps>
      <h3>Steps</h3>
      <ol class="steps">
        ${run.steps.map(
          (step, index) =>
            html`<li ?data-current=${run.step === index}>
              ${step._tag}${run.step === index ? " (now)" : ""}
            </li>`,
        )}
      </ol>
    </section>`;
  }

  private detailView(key: string, row: Row | undefined, now: number) {
    const detail = this.detail?.key === key ? this.detail : undefined;

    const item =
      row?.item ??
      (detail?.kind === "shown" ? detail.explained.item : undefined);

    const named = item === undefined ? undefined : describe(item);
    const machine = item === undefined ? undefined : machineOf(item);

    const fresh =
      item === undefined ? undefined : freshness(this.checks, item, now);

    return html`<div
      class="details"
      data-row=${`detail:${key}`}
      data-detail=${detail?.kind ?? "loading"}
    >
      <div class="page-title">
        ${this.picks.backButton("Back to the list")}
        <h2>${named?.label ?? key}</h2>
        ${
          named === undefined
            ? nothing
            : html`<gw-chip size="small" tone=${toneOf(named.kind)}
                >${named.kind}</gw-chip
              >`
        }
      </div>
      ${
        item === undefined
          ? nothing
          : html`<dl class="facts">
              <dt>Why</dt>
              <dd>${item.why}</dd>
              ${
                item.until === undefined
                  ? nothing
                  : html`<dt>Until</dt>
                      <dd>${item.until}</dd>`
              }
              <dt>Since</dt>
              <dd>
                ${since(DateTime.toEpochMillis(item.since), now)} ·
                ${DateTime.toDate(item.since).toLocaleString()}
              </dd>
              <dt>Coordinator</dt>
              <dd>${item.coordinator}</dd>
              ${
                named?.detail === ""
                  ? nothing
                  : html`<dt>On</dt>
                      <dd>${named?.detail}</dd>`
              }
              ${
                item.work === undefined
                  ? nothing
                  : html`<dt>Work</dt>
                      <dd>${item.work}</dd>`
              }
              ${
                machine === undefined
                  ? nothing
                  : html`<dt>Machine</dt>
                      <dd>${this.machineName(machine)}</dd>`
              }
              ${
                fresh === undefined
                  ? nothing
                  : html`<dt>Last run</dt>
                      <dd data-fresh-text>${fresh.text}</dd>`
              }
            </dl>`
      }
      ${
        row === undefined && this.load === "ready"
          ? html`<gw-alert tone="neutral" data-ended
              >This isn't running any more.</gw-alert
            >`
          : nothing
      }
      <div class="actions">
        ${repeat(
          item === undefined ? [] : this.actionsFor(item),
          (action) => action.value,
          (action) =>
            html`<gw-button
              size="small"
              appearance="outlined"
              variant="neutral"
              data-action=${action.value}
              @click=${action.run}
              >${action.label}</gw-button
            >`,
        )}
      </div>
      ${
        detail === undefined || detail.kind === "loading"
          ? html`<gw-skeleton-lines
              lines="3"
              aria-busy="true"
            ></gw-skeleton-lines>`
          : detail.kind === "failed"
            ? html`<gw-alert tone="danger"
                >The server didn't answer for ${detail.key}.</gw-alert
              >`
            : detail.kind === "gone"
              ? html`<gw-alert tone="neutral"
                  >${detail.key} isn't running any more.</gw-alert
                >`
              : html`${this.chain(
                  [
                    row?.item ?? detail.explained.item,
                    ...detail.explained.chain,
                  ],
                  now,
                )}${
                  detail.run === undefined ? nothing : this.steps(detail.run)
                }`
      }
    </div>`;
  }

  override render() {
    const now = Date.now();
    const work = this.work();
    const away = this.workTime;
    const rows = this.described(this.items, this.names());
    const view = this.view(rows, this.query, this.picked);
    const key = this.picks.selected;

    this.picks.stops = view.shown.map((row) => row.key);

    const tabbable = this.picks.tabbable();

    const list = html`${this.bar(view.counts)}
      ${
        away !== undefined && !away.workTime
          ? html`<gw-alert
              class="banner"
              tone="info"
              data-row="work-time"
              data-banner="work-time"
            >
              ${away.away ? "You're away" : "Outside work time"}: runs that wait
              for work time are held until
              ${DateTime.toDate(away.changesAt).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              })}.
            </gw-alert>`
          : nothing
      }
      ${
        work === undefined
          ? nothing
          : html`<div class="scope quiet" data-work-filter=${work}>
              Showing ${work}
              <gw-button
                appearance="outlined"
                variant="neutral"
                size="small"
                @click=${() => {
                  this.workCleared = true;
                  this.reopen();
                }}
                >Clear</gw-button
              >
            </div>`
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
                    rows.length === 0 ? "Nothing is running" : "Nothing matches"
                  }
                  >${
                    rows.length === 0
                      ? "Runs and checks show here while they work."
                      : "Change the search or the kinds."
                  }</gw-empty-state
                >`
            : html`<gw-context-menu
                targets=".item"
                @open=${this.rowMenu.open}
                @select=${this.rowMenu.select}
              >
                <ul>
                  ${repeat(
                    view.shown,
                    (each) => each.key,
                    (each) => this.row(each, now, each.key === tabbable),
                  )}
                </ul>
              </gw-context-menu>`
        }
      </div>`;

    const detail =
      key === undefined
        ? html`<gw-empty-state
            class="empty"
            heading="Pick a row"
            data-empty="detail"
            >Why it is running, and the chain above it, shows
            here.</gw-empty-state
          >`
        : this.detailView(
            key,
            rows.find((row) => row.key === key),
            now,
          );

    return this.picks.render(list, detail);
  }

  override updated() {
    this.dataset["load"] = this.load;
    this.dataset["everyone"] = String(this.everyone);
    this.dataset["static"] = this.workTime === undefined ? "loading" : "ready";
    this.dataset["query"] = this.query;
    this.dataset["kinds"] = this.picked.join(",");
    this.follows(this.picks.selected);
  }
}

customElements.define("upkeep-live", LivePanel);
