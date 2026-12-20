/**
 * The Log, `<upkeep-log>`: the one log, filtered to the selected coordinator
 * (or every one), recent first. It opens on `log.read` with notable rows only,
 * a switch shows every row, and older rows page in with `before`. New rows
 * arrive through `log.tail` with the same filter and merge at the top by id,
 * so a row the page already has is not drawn twice. The list is virtualised
 * with `@tanstack/lit-virtual`: only the rows in view are in the page. A run's
 * row opens its raw log through `log.raw`, which says when it's gone (raw logs
 * are kept 7 days, for failed or needs-you runs only). Coordinator talk shows
 * who it was from and to. Opened at an automation, a run or an entry (from
 * Automations or a jump), it follows that one: a run goes to the server as the
 * filter, an automation narrows the run rows the server sent, and an entry is
 * scrolled to and marked, paging until it's found.
 */
import { ContextConsumer } from "@lit/context";
import { VirtualizerController } from "@tanstack/lit-virtual";
import type { AutomationId, LogEntryId, RunId } from "@upkeep/api/ids";
import type { Entry, RawLog, Read } from "@upkeep/api/log/Schema";
import * as Log from "@upkeep/api/log/Service";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { DateTime, Effect, Fiber, Option, Schema, Stream } from "effect";
import { html, css, LitElement, nothing, type PropertyValues } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import {
  Clock,
  follow,
  type Following,
  memoised,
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
import { valueOf } from "../search/sheet.ts";
import { readOf } from "./filter.ts";
import { cursorAfter, mergePage, mergeTail, talkOf } from "./merge.ts";

type Load = "loading" | "ready" | "unreachable";

type Raw =
  | { readonly kind: "loading"; readonly run: RunId }
  | { readonly kind: "shown"; readonly raw: RawLog }
  | { readonly kind: "gone"; readonly run: RunId }
  | { readonly kind: "failed"; readonly run: RunId };

/** How many pages are read to find enough rows for a narrowed view, or an entry. */
const fillPages = 6;
const fillRows = 30;

const tones: Record<Entry["level"], string> = {
  info: "neutral",
  warn: "warning",
  error: "danger",
};

const Closing = Schema.Struct({ result: Schema.String });

const decodeClosing = Schema.decodeUnknownOption(Closing);

/** Whether the row is a run's end that failed or is held for him, the runs whose raw log is kept. */
const ended = (entry: Entry) => {
  const closing = decodeClosing(entry.data);

  return (
    Option.isSome(closing) &&
    (closing.value.result === "failed" || closing.value.result === "held")
  );
};

export class LogPanel extends LitElement {
  static override readonly properties = {
    entries: { state: true },
    next: { state: true },
    load: { state: true },
    notableOnly: { state: true },
    everyone: { state: true },
    cleared: { state: true },
    paging: { state: true },
    raw: { state: true },
  };

  static override readonly styles = [
    panel,
    css`
      .list {
        position: relative;
      }

      .space {
        position: relative;
        width: 100%;
      }

      .entry {
        position: absolute;
        top: 0;
        left: 0;
        box-sizing: border-box;
        width: 100%;
        /* The gap under a card is inside the row, so the list measures it */
        padding-block-end: var(--gw-space-2, 0.5rem);
      }
    `,
  ];

  declare private entries: ReadonlyArray<Entry>;
  declare private next: LogEntryId | undefined;
  declare private load: Load;
  declare private notableOnly: boolean;
  declare private everyone: boolean;
  declare private cleared: boolean;
  declare private paging: boolean;
  declare private raw: Raw | undefined;

  private following: Following | undefined;
  private generation = 0;
  private exhausted = false;
  private pageFailed = false;
  private working: Fiber.Fiber<void> | undefined;
  private reading: Fiber.Fiber<void> | undefined;
  private followed: { remote: Remote; filter: string } | undefined;
  private seenTarget: unknown;
  private readonly scroller = createRef<HTMLDivElement>();

  private readonly virtual = new VirtualizerController<HTMLDivElement, Element>(
    this,
    {
      getScrollElement: () => this.scroller.value ?? null,
      count: 0,
      estimateSize: () => 76,
      overscan: 6,
      getItemKey: (index) => this.shown[index]?.id ?? index,
    },
  );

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

  private readonly visible = memoised(
    (
      entries: ReadonlyArray<Entry>,
      automation: AutomationId | undefined,
    ): ReadonlyArray<Entry> =>
      automation === undefined
        ? entries
        : entries.filter((entry) => entry.automation === automation),
  );

  private shown: ReadonlyArray<Entry> = [];

  constructor() {
    super();
    new Clock(this);
    this.entries = [];
    this.next = undefined;
    this.load = "loading";
    this.notableOnly = true;
    this.everyone = false;
    this.cleared = false;
    this.paging = false;
    this.raw = undefined;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    stop(this.following);
    stop(this.working);
    stop(this.reading);
    this.following = undefined;
    this.working = undefined;
    this.reading = undefined;
    this.followed = undefined;
  }

  /** What a jump opened the Log at, until it's cleared. */
  private jump() {
    const target = this.open.value?.target;

    return target?.area === "log" && !this.cleared ? target.params : undefined;
  }

  private read(before?: LogEntryId): Read {
    return readOf({
      coordinator: this.selected.value?.coordinator,
      everyone: this.everyone,
      notableOnly: this.notableOnly,
      jump: this.jump(),
      before,
    });
  }

  private reopen() {
    const remote = this.remote.value;
    const target = this.open.value?.target;

    // A new jump here starts from its own filter again, and scrolls to its
    // entry again even when it's the one the last jump went to
    if (target !== this.seenTarget) {
      this.seenTarget = target;
      this.cleared = false;
      this.focused = undefined;
      this.requestUpdate();
    }

    if (remote === undefined || this.selected.value === undefined) {
      stop(this.following);
      this.following = undefined;
      this.followed = undefined;
      this.load = "loading";

      return;
    }

    const read = this.read();
    const same = JSON.stringify([read, this.jump()]);

    if (this.followed?.remote === remote && this.followed.filter === same)
      return;

    stop(this.following);
    stop(this.working);
    stop(this.reading);

    const generation = ++this.generation;

    this.followed = { remote, filter: same };
    this.dataset["epoch"] = String(Number(this.dataset["epoch"] ?? "0") + 1);
    this.entries = [];
    this.next = undefined;
    this.exhausted = false;
    this.pageFailed = false;
    this.focused = undefined;
    this.load = "loading";
    this.paging = false;
    this.following = follow(
      remote,
      this.watch(
        (before) => this.read(before),
        () => this.generation === generation,
      ),
      () => {
        if (this.generation === generation) this.load = "unreachable";
      },
    );
  }

  private enough() {
    const jump = this.jump();

    if (jump?.entry !== undefined)
      return this.entries.some((entry) => entry.id === jump.entry);

    if (jump?.automation !== undefined)
      return this.visible(this.entries, jump.automation).length >= fillRows;

    return true;
  }

  /**
   * Keeps the older rows' cursor from going back, as `cursorAfter` says.
   */
  private cursor(next: LogEntryId | undefined) {
    const after = cursorAfter(
      { next: this.next, exhausted: this.exhausted },
      next,
    );

    this.next = after.next;
    this.exhausted = after.exhausted;
  }

  private watch(read: (before?: LogEntryId) => Read, current: () => boolean) {
    const loaded = (
      entries: ReadonlyArray<Entry>,
      next: LogEntryId | undefined,
    ) => {
      if (!current()) return;

      this.entries = mergePage(this.entries, entries);
      this.cursor(next);
      this.load = "ready";
    };

    const tailed = (entry: Entry) => {
      if (!current()) return;

      const merged = mergeTail(this.entries, entry);

      if (merged !== this.entries) this.entries = merged;
    };

    const enough = () => this.enough();

    return Effect.gen(function* () {
      const log = yield* Log.Service;
      // Rows that land before the page does are merged over it
      const early: Array<Entry> = [];
      let listed = false;

      const following = yield* log.tail(read()).pipe(
        Stream.runForEach((entry) =>
          Effect.sync(() => (listed ? tailed(entry) : early.push(entry))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );

      const first = yield* log.read(read());

      loaded(first.entries, first.next);

      for (const entry of early) tailed(entry);

      listed = true;

      // A narrowed view, or a row to find, reads further back until it has it
      let next = first.next;

      for (
        let pages = 1;
        next !== undefined && pages < fillPages && !enough();
        pages++
      ) {
        const more = yield* log.read(read(next));

        loaded(more.entries, more.next);
        next = more.next;
      }

      yield* Fiber.join(following);
    });
  }

  private older() {
    const remote = this.remote.value;
    const before = this.next;

    if (remote === undefined || before === undefined || this.paging) return;

    const read = this.read(before);
    const generation = this.generation;

    this.paging = true;
    this.pagesRead += 1;

    const arrived = (
      entries: ReadonlyArray<Entry>,
      next: LogEntryId | undefined,
    ) => {
      if (this.generation !== generation) return;

      this.entries = mergePage(this.entries, entries);
      this.cursor(next);
      this.paging = false;
    };

    const failed = () => {
      if (this.generation !== generation) return;

      // Not tried again until the reader scrolls, asks, or changes the view
      this.pageFailed = true;
      this.paging = false;
    };

    this.reading = remote.runFork(
      Effect.flatMap(Log.Service, (log) => log.read(read)).pipe(
        Effect.map((page) => arrived(page.entries, page.next)),
        Effect.catchCause(() => Effect.sync(failed)),
      ),
    );
  }

  private openRaw(run: RunId) {
    const remote = this.remote.value;

    stop(this.working);
    this.working = undefined;

    if (remote === undefined) return;

    this.raw = { kind: "loading", run };

    const show = (raw: Raw) => {
      this.raw = raw;
    };

    this.working = remote.runFork(
      Effect.flatMap(Log.Service, (log) => log.raw({ run })).pipe(
        Effect.match({
          onSuccess: (raw) => show({ kind: "shown", raw }),
          onFailure: () => show({ kind: "gone", run }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() => show({ kind: "failed", run })),
        ),
      ),
    );
  }

  protected override willUpdate(changed: PropertyValues) {
    if (changed.has("entries") || changed.has("cleared")) {
      this.shown = this.visible(this.entries, this.jump()?.automation);

      if (this.shown.length !== this.counted) {
        this.counted = this.shown.length;
        this.virtual.setOptions({ count: this.shown.length });
      }
    }
  }

  private counted = 0;
  private pagesRead = 0;

  override updated() {
    this.dataset["load"] = this.load;
    this.dataset["everyone"] = String(this.everyone);
    this.dataset["notableOnly"] = String(this.notableOnly);
    this.dataset["count"] = String(this.shown.length);
    this.dataset["next"] = String(this.next !== undefined);
    this.dataset["pages"] = String(this.pagesRead);

    const items = this.virtual.getVirtualizer().getVirtualItems();
    const last = items.at(-1);

    // Scrolling near the end reads the next page of older rows, unless the
    // last one failed and nothing has asked again since
    if (
      last !== undefined &&
      last.index >= this.shown.length - 4 &&
      (this.scroller.value?.scrollTop ?? 0) > 0 &&
      !this.pageFailed
    )
      this.older();

    const entry = this.jump()?.entry;

    if (entry !== undefined && this.focused !== entry) {
      const at = this.shown.findIndex((found) => found.id === entry);

      if (at !== -1) {
        this.focused = entry;
        this.virtual.getVirtualizer().scrollToIndex(at);
      }
    }
  }

  private focused: LogEntryId | undefined;

  private readonly measure = (element: Element | undefined) => {
    if (element !== undefined)
      this.virtual.getVirtualizer().measureElement(element);
  };

  private entryRow(entry: Entry, start: number, index: number, now: number) {
    const talk = entry.kind === "talk" ? talkOf(entry.text) : undefined;
    const focus = this.jump()?.entry === entry.id;

    const run = entry.run;

    return html`<div
      class="entry"
      data-index=${index}
      data-row=${entry.id}
      data-kind=${entry.kind}
      data-level=${entry.level}
      data-notable=${entry.notable}
      data-coordinator=${entry.coordinator ?? ""}
      data-automation=${entry.automation ?? ""}
      data-run=${entry.run ?? ""}
      data-focused=${focus}
      style="transform: translateY(${start}px)"
      ${ref(this.measure)}
    >
      <div class="item" ?data-open=${focus}>
        <div class="line">
          <gw-chip size="xs" tone=${tones[entry.level]}>${entry.kind}</gw-chip>
          <span class="quiet grow">
            ${since(DateTime.toEpochMillis(entry.at), now)} ago
            ${entry.coordinator === undefined ? "" : `· ${entry.coordinator}`}
          </span>
        </div>
        ${
          talk === undefined
            ? nothing
            : html`<div class="quiet" data-talk>
                ${entry.coordinator ?? "?"} to ${talk.to}, ${talk.kind}
              </div>`
        }
        <div data-text>${entry.text}</div>
        ${
          run !== undefined && (entry.level === "error" || ended(entry))
            ? html`<div class="line">
                <gw-button
                  appearance="outlined"
                  variant="neutral"
                  size="small"
                  data-action="raw"
                  @click=${() => this.openRaw(run)}
                  >Raw log</gw-button
                >
              </div>`
            : nothing
        }
      </div>
    </div>`;
  }

  private rawBody(raw: Raw) {
    switch (raw.kind) {
      case "shown":
        return html`<pre>${raw.raw.text}</pre>
          <p class="quiet">
            Kept until ${DateTime.toDate(raw.raw.until).toLocaleDateString()}.
          </p>`;
      case "loading":
        return html`<gw-skeleton-lines
          lines="3"
          aria-busy="true"
        ></gw-skeleton-lines>`;
      case "gone":
        return html`<gw-alert tone="neutral">
          The raw log for ${raw.run} is gone. Raw logs are kept for 7 days, and
          only for failed or needs-you runs.
        </gw-alert>`;
      case "failed":
        return html`<gw-alert tone="danger"
          >The server didn't answer for ${raw.run}.</gw-alert
        >`;
    }
  }

  private rawView() {
    const raw = this.raw;

    if (raw === undefined) return nothing;

    return html`<section class="item" data-row="raw" data-raw=${raw.kind}>
      <header>
        <h3>Raw log</h3>
        <gw-button
          appearance="outlined"
          variant="neutral"
          size="small"
          @click=${() => (this.raw = undefined)}
          >Close</gw-button
        >
      </header>
      ${this.rawBody(raw)}
    </section>`;
  }

  override render() {
    const now = Date.now();
    const virtualizer = this.virtual.getVirtualizer();
    const jump = this.jump();

    const filters = [
      jump?.automation === undefined
        ? undefined
        : `automation ${jump.automation}`,
      jump?.run === undefined ? undefined : `run ${jump.run}`,
      jump?.entry === undefined ? undefined : `entry ${jump.entry}`,
    ].filter((each) => each !== undefined);

    return html`
      <header>
        <h2>Log</h2>
        <span class="line">
          <gw-segmented
            size="small"
            label="Rows"
            data-action="notable"
            .value=${this.notableOnly ? "notable" : "every"}
            .options=${[
              { value: "notable", label: "Notable" },
              { value: "every", label: "Every row" },
            ]}
            @change=${(event: Event) => {
              this.notableOnly = valueOf(event) !== "every";
              this.reopen();
            }}
          ></gw-segmented>
          <gw-segmented
            size="small"
            label="Coordinators"
            data-action="everyone"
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
        </span>
      </header>
      ${
        filters.length === 0
          ? nothing
          : html`<div class="line quiet" data-filter>
              Showing ${filters.join(", ")}
              <gw-button
                appearance="outlined"
                variant="neutral"
                size="small"
                @click=${() => {
                  this.cleared = true;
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
      <div
        class="scroll list"
        ${ref(this.scroller)}
        @scroll=${() => {
          this.pageFailed = false;
        }}
      >
        ${
          this.shown.length === 0
            ? this.load === "loading"
              ? html`<gw-skeleton-lines
                  lines="4"
                  data-empty
                  aria-busy="true"
                ></gw-skeleton-lines>`
              : html`<gw-empty-state data-empty heading="Nothing logged yet"
                  >Rows land here as work happens.</gw-empty-state
                >`
            : html`<div
                class="space"
                style="height: ${virtualizer.getTotalSize()}px"
              >
                ${repeat(
                  virtualizer.getVirtualItems().flatMap((item) => {
                    const entry = this.shown[item.index];

                    return entry === undefined ? [] : [{ entry, item }];
                  }),
                  ({ entry }) => entry.id,
                  ({ entry, item }) =>
                    this.entryRow(entry, item.start, item.index, now),
                )}
              </div>`
        }
        ${
          this.next !== undefined && this.shown.length > 0
            ? html`<gw-button
                appearance="outlined"
                variant="neutral"
                size="small"
                data-action="older"
                ?loading=${this.paging}
                @click=${() => {
                  this.pageFailed = false;
                  this.older();
                }}
                >Older rows</gw-button
              >`
            : nothing
        }
      </div>
      ${this.rawView()}
    `;
  }
}

customElements.define("upkeep-log", LogPanel);
