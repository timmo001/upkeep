/**
 * Now, `<upkeep-live>`: every running session, run and check in one list.
 * It loads `live.snapshot` on first paint (and after a reconnect), then
 * applies `live.changes` one item at a time, so an upsert changes one row and
 * a removal drops one, and nothing refetches. The filter is the selected
 * coordinator (or all of them, or one piece of work Work opened it at) and is
 * sent to the server, so changing it reopens the stream with the new filter
 * rather than filtering a firehose here. A row opens its detail, the chain
 * above it, from `live.explain`. Checks show how fresh the last run of the
 * same check is, read from `checks.list` once, and outside work time the head
 * of the list says runs are held for it, from `runs.workTime`.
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
import type { WorkTimeStatus } from "@upkeep/api/runs/Schema";
import * as Runs from "@upkeep/api/runs/Service";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-divider.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { DateTime, Effect, Fiber, Stream } from "effect";
import { html, LitElement, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { valueOf } from "../search/sheet.ts";
import {
  openContext,
  remoteContext,
  selectedContext,
} from "../shell/contexts.ts";
import type { Remote } from "../shell/remote.ts";
import { applyChange, keyOf } from "./apply.ts";
import {
  Clock,
  follow,
  type Following,
  memoised,
  panel,
  since,
  stop,
} from "./support.ts";

type Load = "loading" | "ready" | "unreachable";

type Detail =
  | { readonly kind: "loading"; readonly key: string }
  | { readonly kind: "shown"; readonly explained: Explained }
  | { readonly kind: "failed"; readonly key: string };

interface Row {
  readonly item: LiveItem;
  readonly key: string;
  readonly kind: string;
  readonly label: string;
  readonly detail: string;
}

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

/** What a row is called on the page. */
const describe = (item: LiveItem) =>
  LiveItem.match(item, {
    Session: (found) => ({
      kind: "Session",
      label: found.title === "" ? found.role : found.title,
      detail: `${found.role}, ${found.state}`,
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
  };

  static override readonly styles = [panel];

  declare private items: ReadonlyArray<LiveItem>;
  declare private load: Load;
  declare private detail: Detail | undefined;
  declare private checks: ReadonlyArray<Check>;
  declare private workTime: WorkTimeStatus | undefined;
  declare private everyone: boolean;
  declare private workCleared: boolean;

  private following: Following | undefined;
  private generation = 0;
  private loading: Fiber.Fiber<void> | undefined;
  private explaining: Fiber.Fiber<void> | undefined;
  private followed: { remote: Remote; filter: string } | undefined;
  private staticFor: Remote | undefined;
  private seenTarget: unknown;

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

  private readonly described = memoised(
    (items: ReadonlyArray<LiveItem>): ReadonlyArray<Row> =>
      items.map((item) => ({ item, key: keyOf(item), ...describe(item) })),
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

    if (remote === undefined) {
      stop(this.following);
      this.following = undefined;
      this.followed = undefined;
      this.load = "loading";

      return;
    }

    // A new jump here starts from its own work again; one that arrives before
    // the remote does is taken up once it has
    if (target !== this.seenTarget) {
      this.seenTarget = target;
      this.workCleared = false;

      if (target?.area === "live" && target.params.key !== undefined)
        this.explain(target.params.key);
    }

    if (this.staticFor !== remote) {
      this.staticFor = remote;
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
      Effect.flatMap(Live.Service, (live) => live.explain({ key })).pipe(
        Effect.match({
          onSuccess: (explained) => show({ kind: "shown", explained }),
          onFailure: () => {
            this.detail = undefined;
          },
        }),
        Effect.catchCause(() =>
          Effect.sync(() => show({ kind: "failed", key })),
        ),
      ),
    );
  }

  private closeDetail() {
    stop(this.explaining);
    this.explaining = undefined;
    this.detail = undefined;
  }

  private row(each: Row, now: number) {
    const { item } = each;
    const fresh = freshness(this.checks, item, now);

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
    >
      <div class="line">
        <gw-chip size="xs" tone=${toneOf(each.kind)}>${each.kind}</gw-chip>
        <gw-button
          appearance="outlined"
          variant="neutral"
          size="small"
          data-explain
          @click=${() => this.explain(each.key)}
          >${each.label}</gw-button
        >
        <span class="quiet age"
          >${since(DateTime.toEpochMillis(item.since), now)}</span
        >
      </div>
      <div>${item.why}</div>
      ${
        item.until === undefined
          ? nothing
          : html`<div class="quiet">Until: ${item.until}</div>`
      }
      <div class="quiet">
        ${[each.detail, item.coordinator, item.work, item.machine]
          .filter((part) => part !== undefined && part !== "")
          .join(" · ")}
      </div>
      ${fresh === undefined ? nothing : html`<div class="quiet">${fresh.text}</div>`}
    </li>`;
  }

  private detailBody(detail: Detail, now: number) {
    switch (detail.kind) {
      case "shown":
        return html`<ul>
          ${[detail.explained.item, ...detail.explained.chain].map(
            (item, index) =>
              html`<li data-link=${keyOf(item)}>
                ${index === 0 ? nothing : html`<gw-divider></gw-divider>`}
                <div class="line">
                  <strong>${describe(item).label}</strong>
                  <span class="quiet">${item.coordinator}</span>
                </div>
                <div>${item.why}</div>
                ${item.until === undefined ? nothing : html`<div class="quiet">${item.until}</div>`}
                <div class="quiet">
                  since ${since(DateTime.toEpochMillis(item.since), now)}
                </div>
              </li>`,
          )}
        </ul>`;
      case "loading":
        return html`<gw-skeleton-lines
          lines="3"
          aria-busy="true"
        ></gw-skeleton-lines>`;
      case "failed":
        return html`<gw-alert tone="danger"
          >The server didn't answer for ${detail.key}.</gw-alert
        >`;
    }
  }

  private detailView(now: number) {
    const detail = this.detail;

    if (detail === undefined) return nothing;

    return html`<section
      class="item"
      data-row=${`detail:${detail.kind === "shown" ? keyOf(detail.explained.item) : detail.key}`}
      data-detail=${detail.kind}
    >
      <header>
        <h3>Why it's running</h3>
        <gw-button
          appearance="outlined"
          variant="neutral"
          size="small"
          @click=${() => this.closeDetail()}
          >Close</gw-button
        >
      </header>
      ${this.detailBody(detail, now)}
    </section>`;
  }

  override render() {
    const now = Date.now();
    const work = this.work();
    const away = this.workTime;
    const rows = this.described(this.items);

    return html`
      <header>
        <h2>Now</h2>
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
      </header>
      ${
        away !== undefined && !away.workTime
          ? html`<gw-alert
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
          : html`<div class="line quiet" data-work-filter=${work}>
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
          ? html`<gw-alert tone="warning" urgent
              >The server didn't answer. Trying again.</gw-alert
            >`
          : nothing
      }
      <div class="scroll">
        ${
          rows.length === 0
            ? this.load === "loading"
              ? html`<gw-skeleton-lines
                  lines="4"
                  data-empty
                  aria-busy="true"
                ></gw-skeleton-lines>`
              : html`<gw-empty-state data-empty heading="Nothing is running"
                  >Runs and checks show here while they work.</gw-empty-state
                >`
            : html`<ul>
                ${repeat(
                  rows,
                  (each) => each.key,
                  (each) => this.row(each, now),
                )}
              </ul>`
        }
        ${this.detailView(now)}
      </div>
    `;
  }

  override updated() {
    this.dataset["load"] = this.load;
    this.dataset["everyone"] = String(this.everyone);
    this.dataset["static"] = this.workTime === undefined ? "loading" : "ready";
  }
}

customElements.define("upkeep-live", LivePanel);
