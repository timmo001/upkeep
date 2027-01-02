/**
 * The Log, `<upkeep-log>`: the one log, filtered to the selected coordinator
 * (or every one), recent first, as a tab of the wide Activity sheet: the
 * rows on the left with their filter bar, and the picked row's detail on the
 * right (a page of its own on a narrow screen), with its raw log when it has
 * one. It opens on `log.read` with notable rows only, a switch shows every
 * row, and older rows page in with `before`. New rows arrive through
 * `log.tail` with the same filter and merge at the top by id, so a row the
 * page already has is not drawn twice. The search, the level and the kind
 * narrow the rows already read, without reading again. The list is virtualised
 * with `@tanstack/lit-virtual`: only the rows in view are in the page, and the
 * arrow keys scroll to the row they reach. A run's failed or held row opens
 * its raw log through `log.raw` when picked, which says when it's gone (raw
 * logs are kept 7 days, for failed or needs-you runs only). Coordinator talk
 * shows who it was from and to. Opened at an automation, a run or an entry
 * (from Automations or a jump), it follows that one: a run goes to the server
 * as the filter, an automation narrows the run rows the server sent, and an
 * entry is scrolled to and picked, paging until it's found.
 */
import { ContextConsumer } from "@lit/context";
import { VirtualizerController } from "@tanstack/lit-virtual";
import {
  HeldId,
  LogEntryId,
  RepoSlug,
  SessionId,
  type AutomationId,
  type RunId,
} from "@upkeep/api/ids";
import type { Entry, RawLog, Read } from "@upkeep/api/log/Schema";
import * as Log from "@upkeep/api/log/Service";
import { Fired } from "@upkeep/api/runs/Schema";
import * as Runs from "@upkeep/api/runs/Service";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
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
  since,
  stop,
} from "../live/support.ts";
import { valueOf } from "../search/sheet.ts";
import {
  openContext,
  remoteContext,
  selectedContext,
} from "../shell/contexts.ts";
import { PickedRow, pickedRowStyles } from "../shell/picked-row.ts";
import type { Remote } from "../shell/remote.ts";
import { withMark } from "../shell/mark-element.ts";
import { markFor, marksContext } from "../shell/marks.ts";
import { matchesQuery } from "../shell/search.ts";
import {
  phArrowClockwise,
  phArrowCounterClockwise,
  phChatCircle,
  phPlay,
  phQuestion,
  phStack,
} from "../icons.ts";
import {
  moreButton,
  moreStyles,
  type RowAction,
  RowMenu,
} from "../row-menu.ts";
import { readOf } from "./filter.ts";
import { cursorAfter, mergePage, mergeTail, talkOf } from "./merge.ts";

type Load = "loading" | "ready" | "unreachable";

const heldIn = Schema.decodeUnknownOption(Schema.Struct({ held: HeldId }));

const sessionIn = Schema.decodeUnknownOption(
  Schema.Struct({ session: SessionId }),
);

/** The decision and the session a row's data names, for its Open buttons. */
const linksOf = (data: Entry["data"]) => ({
  held: Option.getOrUndefined(heldIn(data))?.held,
  session: Option.getOrUndefined(sessionIn(data))?.session,
});

type Raw =
  | { readonly kind: "loading"; readonly run: RunId }
  | { readonly kind: "shown"; readonly run: RunId; readonly raw: RawLog }
  | { readonly kind: "gone"; readonly run: RunId }
  | { readonly kind: "failed"; readonly run: RunId };

/** How many pages are read to find enough rows for a narrowed view, or an entry. */
const fillPages = 6;
const fillRows = 30;

const everything = "all";

const levels: ReadonlyArray<Entry["level"]> = ["info", "warn", "error"];

const tones: Record<Entry["level"], string> = {
  info: "neutral",
  warn: "warning",
  error: "danger",
};

const Closing = Schema.Struct({ result: Schema.String });

const decodeClosing = Schema.decodeUnknownOption(Closing);

const decodeEntry = Schema.decodeUnknownOption(LogEntryId);

/** What a drift landing's row keeps for Undo: the branch, its parent, the tip before and the tip the landing made. */
const Landing = Schema.Struct({
  repo: RepoSlug,
  branch: Schema.NonEmptyString,
  parent: Schema.NonEmptyString,
  oldTip: Schema.NonEmptyString,
  pushed: Schema.NonEmptyString,
});

/** What an undo's row keeps for lifting the park it left. */
const Undone = Schema.Struct({
  repo: RepoSlug,
  branch: Schema.NonEmptyString,
  parent: Schema.NonEmptyString,
  undone: Schema.Struct({ oldTip: Schema.NonEmptyString }),
});

const decodeLanding = Schema.decodeUnknownOption(Landing);

const decodeUndone = Schema.decodeUnknownOption(Undone);

/** A button pressed on a row, and how it went. */
interface Acted {
  readonly entry: LogEntryId;
  readonly what: "undo" | "unpark";
  readonly state: "asking" | "queued" | "failed";
}

/** Whether the row is a run's end that failed or is held for him, the runs whose raw log is kept. */
const ended = (entry: Entry) => {
  const closing = decodeClosing(entry.data);

  return (
    Option.isSome(closing) &&
    (closing.value.result === "failed" || closing.value.result === "held")
  );
};

/** The run whose raw log a row has: only a failed or held run's end, or an error. */
const rawRunOf = (entry: Entry | undefined) =>
  entry?.run !== undefined && (entry.level === "error" || ended(entry))
    ? entry.run
    : undefined;

interface Narrow {
  readonly automation: AutomationId | undefined;
  readonly query: string;
  readonly level: Entry["level"] | undefined;
  readonly kind: string | undefined;
}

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
    query: { state: true },
    level: { state: true },
    kind: { state: true },
    acted: { state: true },
  };

  static override readonly styles = [
    pickedRowStyles,
    moreStyles,
    css`
      .scroll {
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
      }

      .item {
        grid-template-columns: minmax(0, 1fr) minmax(1.75rem, auto);
        grid-template-areas:
          "title more"
          "meta more";
        border-block-end: var(--gw-border-width) solid
          var(--gw-color-border-quiet);
      }

      .item .coordinator {
        display: none;
      }

      @container (width >= 28rem) {
        .item {
          grid-template-columns:
            minmax(10rem, 1fr) minmax(4rem, 7rem)
            minmax(1.75rem, auto);
          grid-template-areas: "title coordinator more";
        }

        .item .coordinator {
          display: block;
        }
      }

      .item > [data-menu-trigger] {
        grid-area: more;
      }

      .item .open {
        grid-area: title;
      }

      .item .coordinator {
        grid-area: coordinator;
      }

      .item .meta {
        grid-area: meta;
        padding-block-end: var(--gw-space-1);
      }

      @container (width >= 28rem) {
        .item .meta {
          display: none;
        }
      }

      .entry[data-focused="true"] .item {
        box-shadow: inset 0 0 0 var(--gw-focus-width) var(--gw-color-focus);
      }

      .older {
        margin: var(--gw-space-2) var(--gw-space-3);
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

      .body {
        white-space: pre-wrap;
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
  declare private query: string;
  declare private level: Entry["level"] | undefined;
  declare private kind: string | undefined;
  declare private acted: Acted | undefined;

  private following: Following | undefined;
  private generation = 0;
  private exhausted = false;
  private pageFailed = false;
  private working: Fiber.Fiber<void> | undefined;
  private reading: Fiber.Fiber<void> | undefined;
  private followed: { remote: Remote; filter: string } | undefined;
  private seenTarget: unknown;
  /** A run or automation jump picks its newest row once the rows are in. */
  private pickFirst = false;
  private readonly scroller = createRef<HTMLDivElement>();

  private readonly picks = new PickedRow<LogEntryId>(this, {
    sheet: undefined,
    param: "entry",
    widthKey: "upkeep.log.list.width",
    listLabel: "Log entries",
    detailLabel: "Log entry",
    transition: false,
    decode: (raw) => Option.getOrUndefined(decodeEntry(raw)),
    reveal: (id) => {
      const at = this.shown.findIndex((found) => found.id === id);

      if (at !== -1) this.virtual.getVirtualizer().scrollToIndex(at);
    },
  });

  private readonly virtual = new VirtualizerController<HTMLDivElement, Element>(
    this,
    {
      getScrollElement: () => this.scroller.value ?? null,
      count: 0,
      estimateSize: () => this.rowHeight,
      overscan: 6,
      getItemKey: (index) => this.shown[index]?.id ?? index,
    },
  );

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

  private readonly visible = memoised(
    (entries: ReadonlyArray<Entry>, narrow: Narrow): ReadonlyArray<Entry> =>
      narrow.automation === undefined &&
      narrow.query.trim() === "" &&
      narrow.level === undefined &&
      narrow.kind === undefined
        ? entries
        : entries.filter(
            (entry) =>
              (narrow.automation === undefined ||
                entry.automation === narrow.automation) &&
              (narrow.level === undefined || entry.level === narrow.level) &&
              (narrow.kind === undefined || entry.kind === narrow.kind) &&
              matchesQuery(
                [entry.text, entry.kind, entry.coordinator, entry.run]
                  .filter((part) => part !== undefined)
                  .join(" "),
                narrow.query,
              ),
          ),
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
    this.query = "";
    this.level = undefined;
    this.kind = undefined;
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

  private narrowed(): Narrow {
    return {
      automation: this.jump()?.automation,
      query: this.query,
      level: this.level,
      kind: this.kind,
    };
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

    // A new jump here starts from its own filter again, and scrolls to and
    // picks its entry again even when it's the one the last jump went to
    if (target !== this.seenTarget) {
      this.seenTarget = target;
      this.cleared = false;
      this.focused = undefined;

      if (target?.area === "log") {
        if (target.params.entry !== undefined)
          this.picks.pick(target.params.entry);
        else
          this.pickFirst =
            target.params.run !== undefined ||
            target.params.automation !== undefined;
      }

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

    const narrow = this.narrowed();

    if (
      narrow.automation !== undefined ||
      narrow.query.trim() !== "" ||
      narrow.level !== undefined ||
      narrow.kind !== undefined
    )
      return this.visible(this.entries, narrow).length >= fillRows;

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

    const paged = () => {
      this.pagesRead += 1;
    };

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
        paged();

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
          onSuccess: (raw) => show({ kind: "shown", run, raw }),
          onFailure: () => show({ kind: "gone", run }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() => show({ kind: "failed", run })),
        ),
      ),
    );
  }

  /** The picked row's raw log is read when it has one, and let go when another is picked. */
  private follows(entry: Entry | undefined) {
    const run = rawRunOf(entry);

    if (run === undefined) {
      if (this.raw !== undefined) {
        stop(this.working);
        this.working = undefined;
        this.raw = undefined;
      }

      return;
    }

    if (this.raw?.run !== run && this.remote.value !== undefined)
      this.openRaw(run);
  }

  protected override willUpdate(changed: PropertyValues) {
    if (
      changed.has("entries") ||
      changed.has("cleared") ||
      changed.has("query") ||
      changed.has("level") ||
      changed.has("kind")
    ) {
      this.shown = this.visible(this.entries, this.narrowed());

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
    this.dataset["query"] = this.query;
    this.dataset["level"] = this.level ?? "";
    this.dataset["kind"] = this.kind ?? "";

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

    // A run or automation jump picks the newest row it shows
    const first = this.shown[0];

    if (this.pickFirst && first !== undefined && this.load === "ready") {
      this.pickFirst = false;
      this.picks.pick(first.id);
    }

    this.follows(
      this.entries.find((found) => found.id === this.picks.selected),
    );
  }

  private focused: LogEntryId | undefined;

  /** What a row not measured yet is taken to be: the last one measured, as rows are alike at a width */
  private rowHeight = 56;

  private readonly measure = (element: Element | undefined) => {
    if (element === undefined) return;

    const height = element.getBoundingClientRect().height;

    if (height > 0) this.rowHeight = height;

    this.virtual.getVirtualizer().measureElement(element);
  };

  private markedCoordinator(id: string) {
    return withMark(markFor(this.marks.value, id, id), id);
  }

  private entryRow(
    entry: Entry,
    start: number,
    index: number,
    now: number,
    tabbable: boolean,
  ) {
    const focus = this.jump()?.entry === entry.id;
    const picked = this.picks.selected === entry.id;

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
      <div
        class="item"
        aria-current=${picked ? "true" : nothing}
        @click=${() => this.picks.pick(entry.id)}
      >
        <button
          type="button"
          class="open"
          data-open=${entry.id}
          tabindex=${tabbable ? 0 : -1}
        >
          <gw-chip size="xs" tone=${tones[entry.level]}>${entry.kind}</gw-chip>
          <span class="quiet"
            >${since(DateTime.toEpochMillis(entry.at), now)}</span
          >
          <span class="title" data-text>${entry.text}</span>
        </button>
        <span class="quiet coordinator"
          >${
            entry.coordinator === undefined
              ? ""
              : // On one coordinator's log every row would have the same mark
                this.everyone
                ? this.markedCoordinator(entry.coordinator)
                : entry.coordinator
          }</span
        >
        ${
          [entry.coordinator, entry.run, entry.automation].some(
            (part) => part !== undefined,
          )
            ? html`<span class="quiet meta"
                >${[
                  this.everyone && entry.coordinator !== undefined
                    ? this.markedCoordinator(entry.coordinator)
                    : entry.coordinator,
                  entry.run,
                  entry.automation,
                ]
                  .filter((part) => part !== undefined)
                  .flatMap((part, index) =>
                    index === 0 ? [part] : [" · ", part],
                  )}</span
              >`
            : nothing
        }
        ${this.actionsFor(entry).length === 0 ? nothing : moreButton}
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

  private rawView(entry: Entry) {
    const run = rawRunOf(entry);
    const raw = this.raw;

    if (run === undefined || raw === undefined || raw.run !== run)
      return nothing;

    return html`<section data-row=${`raw:${raw.run}`} data-raw=${raw.kind}>
      <h3>Raw log</h3>
      ${this.rawBody(raw)}
    </section>`;
  }

  /**
   * Asks the entry's automation to undo a landing or lift the park an undo
   * left: a hand firing of it with the request in the payload, which its drift
   * step does, and says what came of in a new row.
   */
  private ask(
    entry: Entry,
    what: Acted["what"],
    repo: RepoSlug,
    branch: string,
    payload: typeof Schema.Json.Type,
  ) {
    const remote = this.remote.value;
    const automation = entry.automation;

    if (remote === undefined || automation === undefined) return;

    const set = (state: Acted["state"]) => {
      this.acted = { entry: entry.id, what, state };
    };

    set("asking");

    remote.runFork(
      Effect.flatMap(Runs.Service, (runs) =>
        runs.queue({
          automation,
          fired: Fired.cases.ByHand.make({
            by: "dashboard",
            repo,
            bindings: { repo, branch, payload },
          }),
        }),
      ).pipe(
        Effect.match({
          onSuccess: () => set("queued"),
          onFailure: () => set("failed"),
        }),
        Effect.catchCause(() => Effect.sync(() => set("failed"))),
      ),
    );
  }

  /** What a row can do: its detail's buttons and its menu's entries. */
  private actionsFor(entry: Entry): ReadonlyArray<RowAction> {
    const { held, session: named } = linksOf(entry.data);
    const { automation, work, coordinator } = entry;
    // A row about a session has it even where its data names none
    const session = named ?? entry.session;
    const landing = decodeLanding(entry.data);
    const undone = decodeUndone(entry.data);
    const acted = this.acted?.entry === entry.id ? this.acted : undefined;
    const busy = acted?.state === "asking" || acted?.state === "queued";
    const actions: Array<RowAction> = [];

    if (automation !== undefined)
      actions.push({
        value: "automation",
        label: "Open the automation",
        icon: phArrowClockwise,
        run: () =>
          this.open.value?.open({
            area: "automations",
            params: { automation },
          }),
      });

    if (work !== undefined)
      actions.push({
        value: "work",
        label: "Open the work",
        icon: phStack,
        run: () => this.open.value?.open({ area: "work", params: { work } }),
      });

    if (held !== undefined)
      actions.push({
        value: "held",
        label: "Open the decision",
        icon: phQuestion,
        run: () =>
          this.open.value?.open({ area: "decisions", params: { held } }),
      });

    if (session !== undefined)
      actions.push({
        value: "session",
        label: "Open the session",
        icon: phChatCircle,
        run: () => {
          if (coordinator !== undefined)
            this.selected.value?.select(coordinator);

          this.selected.value?.selectSession(session);
          this.open.value?.open("chat");
        },
      });

    if (automation !== undefined && Option.isSome(landing)) {
      const { repo, branch, parent, oldTip, pushed } = landing.value;

      actions.push({
        value: "undo",
        label: "Undo",
        icon: phArrowCounterClockwise,
        disabled: busy,
        run: () =>
          this.ask(entry, "undo", repo, branch, {
            undo: { branch, parent, oldTip, newTip: pushed },
          }),
      });
    }

    if (automation !== undefined && Option.isSome(undone)) {
      const { repo, branch, parent } = undone.value;

      actions.push({
        value: "unpark",
        label: "Unpark",
        icon: phPlay,
        disabled: busy,
        run: () =>
          this.ask(entry, "unpark", repo, branch, {
            unpark: { branch, parent },
          }),
      });
    }

    return actions;
  }

  /** The menu of a row. Undo and Unpark pick it first, since its detail is where their outcome shows. */
  private readonly rowMenu = new RowMenu((row) => {
    const id = row.closest(".entry")?.getAttribute("data-row");
    const entry = this.entries.find((found) => found.id === id);

    return entry === undefined
      ? undefined
      : {
          name: `the ${entry.kind} row`,
          actions: this.actionsFor(entry).map((action) =>
            action.value === "undo" || action.value === "unpark"
              ? {
                  ...action,
                  run: () => {
                    this.picks.pick(entry.id);
                    action.run();
                  },
                }
              : action,
          ),
        };
  });

  /** How the asked Undo or Unpark went. */
  private actedOn(entry: Entry) {
    const acted = this.acted?.entry === entry.id ? this.acted : undefined;

    return acted === undefined || acted.state === "asking"
      ? nothing
      : html`<gw-alert
          tone=${acted.state === "queued" ? "neutral" : "danger"}
          data-acted=${acted.state}
        >
          ${
            acted.state === "failed"
              ? "The server didn't take that."
              : acted.what === "undo"
                ? "Undo queued. A new row says whether the branch went back."
                : "Unpark queued. A new row says it was done."
          }
        </gw-alert>`;
  }

  private detailView(entry: Entry) {
    const talk = entry.kind === "talk" ? talkOf(entry.text) : undefined;
    const data = entry.data;

    return html`<div
      class="details"
      data-detail=${entry.id}
      data-row=${`detail:${entry.id}`}
    >
      <div class="page-title">
        ${this.picks.backButton("Back to the log")}
        <h2>${entry.kind}</h2>
        <gw-chip size="small" tone=${tones[entry.level]}
          >${entry.level}</gw-chip
        >
        ${
          entry.notable
            ? html`<gw-chip size="small">notable</gw-chip>`
            : nothing
        }
      </div>
      <p class="body" data-body>${entry.text}</p>
      <dl class="facts">
        <dt>When</dt>
        <dd>
          ${since(DateTime.toEpochMillis(entry.at), Date.now())} ago ·
          ${DateTime.toDate(entry.at).toLocaleString()}
        </dd>
        ${
          entry.coordinator === undefined
            ? nothing
            : html`<dt>${talk === undefined ? "Coordinator" : "From"}</dt>
                <dd>${this.markedCoordinator(entry.coordinator)}</dd>`
        }
        ${
          talk === undefined
            ? nothing
            : html`<dt>To</dt>
                <dd data-talk>${talk.to}, ${talk.kind}</dd>`
        }
        ${
          entry.automation === undefined
            ? nothing
            : html`<dt>Automation</dt>
                <dd>${entry.automation}</dd>`
        }
        ${
          entry.run === undefined
            ? nothing
            : html`<dt>Run</dt>
                <dd>${entry.run}</dd>`
        }
        ${
          entry.work === undefined
            ? nothing
            : html`<dt>Work</dt>
                <dd>${entry.work}</dd>`
        }
      </dl>
      <div class="actions">
        ${repeat(
          this.actionsFor(entry),
          (action) => action.value,
          (action) =>
            html`<gw-button
              size="small"
              appearance="outlined"
              variant="neutral"
              data-action=${action.value}
              ?disabled=${action.disabled === true}
              @click=${action.run}
              >${action.label}</gw-button
            >`,
        )}
        ${this.actedOn(entry)}
      </div>
      ${
        data === undefined || JSON.stringify(data) === "{}"
          ? nothing
          : html`<section data-data>
              <h3>Data</h3>
              <pre class="mono">${JSON.stringify(data, null, 2)}</pre>
            </section>`
      }
      ${this.rawView(entry)}
    </div>`;
  }

  private bar(kinds: ReadonlyArray<string>) {
    return html`<div class="bar" role="group" aria-label="Log filters">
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
          this.pageFailed = false;
        }}
      ></gw-input>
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
      <gw-select
        size="small"
        label="Level"
        label-hidden
        data-filter="level"
        .value=${this.level ?? everything}
        .options=${[
          { value: everything, label: "Any level" },
          ...levels.map((level) => ({ value: level, label: level })),
        ]}
        @change=${(event: Event) => {
          this.level = levels.find((level) => level === valueOf(event));
        }}
      ></gw-select>
      <gw-select
        size="small"
        label="Kind"
        label-hidden
        data-filter="kind"
        .value=${this.kind ?? everything}
        .options=${[
          { value: everything, label: "Any kind" },
          ...kinds.map((kind) => ({ value: kind, label: kind })),
        ]}
        @change=${(event: Event) => {
          this.kind = kinds.find((kind) => kind === valueOf(event));
        }}
      ></gw-select>
    </div>`;
  }

  override render() {
    const now = Date.now();
    const virtualizer = this.virtual.getVirtualizer();
    const jump = this.jump();

    const drawn = virtualizer.getVirtualItems().flatMap((item) => {
      const entry = this.shown[item.index];

      return entry === undefined ? [] : [{ entry, item }];
    });

    const filters = [
      jump?.automation === undefined
        ? undefined
        : `automation ${jump.automation}`,
      jump?.run === undefined ? undefined : `run ${jump.run}`,
      jump?.entry === undefined ? undefined : `entry ${jump.entry}`,
    ].filter((each) => each !== undefined);

    this.picks.stops = this.shown.map((entry) => entry.id);

    const cursor = this.picks.tabbable();

    const tabbable = drawn.some(({ entry }) => entry.id === cursor)
      ? cursor
      : drawn[0]?.entry.id;

    const key = this.picks.selected;

    const entry =
      key === undefined
        ? undefined
        : this.entries.find((found) => found.id === key);

    const list = html`${this.bar(
        [...new Set(this.entries.map((found) => found.kind))].toSorted(),
      )}
      ${
        filters.length === 0
          ? nothing
          : html`<div class="scope quiet" data-filter>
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
          ? html`<gw-alert class="banner" tone="warning" urgent
              >The server didn't answer. Trying again.</gw-alert
            >`
          : nothing
      }
      <div
        class="scroll"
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
              : html`<gw-empty-state
                  class="empty"
                  data-empty
                  heading=${
                    this.entries.length === 0
                      ? "Nothing logged yet"
                      : "Nothing matches"
                  }
                  >${
                    this.entries.length === 0
                      ? "Rows land here as work happens."
                      : "Change the search or the filters, or read older rows."
                  }</gw-empty-state
                >`
            : html`<gw-context-menu
                targets=".item"
                @open=${this.rowMenu.open}
                @select=${this.rowMenu.select}
              >
                <div
                  class="space"
                  style="height: ${virtualizer.getTotalSize()}px"
                >
                  ${repeat(
                    drawn,
                    ({ entry }) => entry.id,
                    ({ entry, item }) =>
                      this.entryRow(
                        entry,
                        item.start,
                        item.index,
                        now,
                        entry.id === tabbable,
                      ),
                  )}
                </div>
              </gw-context-menu>`
        }
        ${
          this.next !== undefined &&
          (this.shown.length > 0 || this.entries.length > 0)
            ? html`<gw-button
                class="older"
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
      </div>`;

    const detail =
      key === undefined
        ? html`<gw-empty-state
            class="empty"
            heading="Pick a row"
            data-empty="detail"
            >The whole entry, and the raw log of a failed run, show
            here.</gw-empty-state
          >`
        : entry === undefined
          ? this.load === "ready" && !this.paging
            ? html`<div class="details">
                <div class="page-title">
                  ${this.picks.backButton("Back to the log")}
                </div>
                <gw-empty-state
                  class="empty"
                  heading="That row isn't loaded"
                  data-empty="missing"
                  >It is older than the rows read, or isn't in this
                  view.</gw-empty-state
                >
              </div>`
            : html`<gw-skeleton-lines
                lines="4"
                aria-busy="true"
              ></gw-skeleton-lines>`
          : this.detailView(entry);

    return this.picks.render(list, detail);
  }
}

customElements.define("upkeep-log", LogPanel);
