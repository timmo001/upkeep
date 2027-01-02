/**
 * The Work sheet, `<upkeep-work>`, a wide sheet with all the work as one
 * queue: a `gw-table` (`table.ts`) of each piece's title and written line,
 * what Upkeep sees, its coordinator and workers and its age, in the server's
 * groups and order. The last three groups start folded. The table's own bar
 * has the search, the coordinator and a quick filter for each group; what's
 * folded and picked there is kept on this device (the search starts empty).
 *
 * The queue is `work.queue`, read while the sheet shows: after `work.changes`
 * and on a timer, as the Inbox, sessions and pull requests move rows without
 * changing any work. A move, a park or a done shows at once (`queue.ts`) and
 * is put back with a word if the server refuses it.
 *
 * With nothing picked the table has the whole sheet. A picked piece opens
 * beside it, or as a page of its own on a narrow screen, with why it's in its
 * group, what's written about it, the workers on it (`live.snapshot` and
 * `live.changes`), its body, stages, state, links, Inbox thread and branch
 * claims, and can be edited, moved on, linked and unlinked. Starting work is
 * the coordinator's, never the dashboard's. A jump here
 * (`open({ area: "work", params })`) picks the piece. It is in the address
 * (`work`), so Back, the chevron and Escape return to the list.
 */
import { CoordinatorId, WorkId } from "@upkeep/api/ids";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { type LiveChange, LiveItem } from "@upkeep/api/live/Schema";
import * as Live from "@upkeep/api/live/Service";
import { unauthorized } from "@upkeep/api/remote";
import {
  type Queue,
  Reason,
  Service as QueueService,
  type Group,
  groups,
  type Row,
} from "@upkeep/api/work/Queue";
import type {
  BranchClaim,
  GoalNotFound,
  Kind,
  Link,
  Stage,
  StageNotAllowed,
  State,
  Work,
  WorkNotFound,
  WorkPatch,
} from "@upkeep/api/work/Schema";
import * as WorkService from "@upkeep/api/work/Service";
import { ContextConsumer } from "@lit/context";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import type { GwTable, TableRow } from "@timmo001/groundwork-ui/gw-table.ts";
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import {
  Cause,
  DateTime,
  Effect,
  Fiber,
  Match,
  Option,
  Predicate,
  Schedule,
  Schema,
  Stream,
  Struct,
} from "effect";
import { css, html, nothing, render, type PropertyValues } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-copy.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { openOutside } from "../android-app.ts";
import { applyChange as applyLive, keyOf } from "../live/apply.ts";
import {
  follow,
  type Following,
  memoised,
  since,
  stop,
  Clock,
} from "../live/support.ts";
import type { RowAction } from "../row-menu.ts";
import { checkedOf, Sheet, valueOf } from "../search/sheet.ts";
import { copy } from "../sessions/actions.ts";
import { stateWords } from "../sessions/nav.ts";
import { sheetActionsContext } from "../shell/contexts.ts";
import { homeContext } from "../shell/home.ts";
import { withMark } from "../shell/mark-element.ts";
import { type Marks, markFor, marksContext } from "../shell/marks.ts";
import { itemLink } from "../shell/item-link.ts";
import { PickedRow, pickedRowStyles } from "../shell/picked-row.ts";
import { type Home, inOrder } from "../shell/order.ts";
import type { Remote } from "../shell/remote.ts";
import { ago, TableRows } from "../shell/table.ts";
import {
  linkItem,
  linkKinds,
  type LinkKind,
  linkText,
  parseLink,
} from "./link.ts";
import {
  applyChange,
  type Change,
  chipOf,
  foldedByDefault,
  groupLabel,
  movesOf,
  oldest,
  reasonDetail,
  reasonWords,
  saidOf,
  searchText,
  leaves,
  threadUrl,
} from "./queue.ts";
import { columnsOf, filtersOf, rowsOf, saidIcon } from "./table.ts";

const kinds: ReadonlyArray<Kind> = ["task", "bug", "feature", "research"];

/** Where an action was asked for: a control that stays, or a row's menu, which has closed. */
type From = "button" | "menu";

const allStages: ReadonlyArray<Stage> = ["research", "spec", "build", "review"];

const states: ReadonlyArray<State> = [
  "todo",
  "in-progress",
  "review",
  "done",
  "backlog",
];

const stateLabel: Record<State, string> = {
  todo: "To do",
  "in-progress": "In progress",
  review: "Review",
  done: "Done",
  backlog: "Backlog",
};

const storage = getStorage();

const filtersKey = "upkeep.work.filters";
const foldedKey = "upkeep.work.groups";
const widthKey = "upkeep.work.list.width";

interface Filters {
  readonly query: string;
  readonly coordinator: CoordinatorId | undefined;
  readonly groups: ReadonlyArray<Group>;
}

const noFilters: Filters = { query: "", coordinator: undefined, groups: [] };

const Stored = Schema.Struct({
  coordinator: Schema.optionalKey(CoordinatorId),
  groups: Schema.optionalKey(Schema.Array(Schema.Literals(groups))),
});

const storedFilters = (): Filters => {
  const stored = Option.getOrElse(
    Schema.decodeUnknownOption(Stored)(storage.get(filtersKey)),
    (): typeof Stored.Type => ({}),
  );

  return {
    query: "",
    coordinator: stored.coordinator,
    groups: stored.groups ?? [],
  };
};

const storedFolded = () =>
  Option.getOrElse(
    Schema.decodeUnknownOption(Schema.Array(Schema.String))(
      storage.get(foldedKey),
    ),
    () => foldedByDefault,
  );

const decodeWork = Schema.decodeUnknownOption(WorkId);

/** Whether the table has every group with a match open, whatever is kept folded. */
const narrowing = (filters: Filters) =>
  filters.query.trim() !== "" || filters.groups.length > 0;

/** The rows the table shows, for Previous and Next to walk. */
const matching = (
  rows: ReadonlyArray<Row>,
  filters: Filters,
  nameOf: (id: CoordinatorId) => string,
) => {
  const query = filters.query.toLowerCase();

  return rows.filter(
    (row) =>
      (filters.coordinator === undefined ||
        row.work.coordinator === filters.coordinator) &&
      (filters.groups.length === 0 || filters.groups.includes(row.group)) &&
      searchText(row, nameOf(row.work.coordinator))
        .toLowerCase()
        .includes(query),
  );
};

interface Draft {
  readonly title: string;
  readonly body: string;
}

interface Creating {
  readonly title: string;
  readonly kind: Kind;
  readonly stages: ReadonlyArray<Stage>;
}

/** A change shown before the server has it: `settled` is the last read sent when the server took it. */
interface Pending {
  readonly change: Change;
  settled: number | undefined;
}

const emptyCreating: Creating = {
  title: "",
  kind: "task",
  stages: ["build"],
};

export class WorkSheet extends Sheet {
  static override readonly properties = {
    queue: { state: true },
    older: { state: true },
    problem: { state: true },
    pending: { state: true },
    filters: { state: true },
    folded: { state: true },
    peeked: { state: true },
    coordinators: { state: true },
    claims: { state: true },
    workers: { state: true },
    lone: { state: true },
    drafts: { state: true },
    errors: { state: true },
    busy: { state: true },
    creating: { state: true },
    linking: { state: true },
  };

  static override readonly styles = [
    pickedRowStyles,
    css`
      /* The table takes the pane's height, so its rows scroll under its bar and headings */
      .list {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
        box-sizing: border-box;
        min-height: 0;
        padding: var(--gw-space-2);
      }

      gw-table {
        flex: 1;
        min-height: 0;
      }

      .new {
        display: grid;
        gap: var(--gw-space-3);
        padding: var(--gw-space-2);
      }

      .head {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
        padding-block-start: var(--gw-space-2);
      }

      .head .position {
        flex: 1 1 0;
        min-width: 0;
        white-space: normal;
      }

      .body {
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }

      .stages {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
      }

      .links li,
      .workers li,
      .sees li {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
        overflow-wrap: anywhere;
      }

      .said {
        display: flex;
        gap: var(--gw-space-2);
        overflow-wrap: anywhere;
      }

      .said[data-faded] {
        opacity: 0.6;
      }

      .ident {
        overflow-wrap: anywhere;
        white-space: normal;
      }

      .grow {
        flex: 1 1 12rem;
        min-width: 0;
      }
    `,
  ];

  declare private queue: Queue | undefined;
  /** The server has no `work.queue`. */
  declare private older: boolean;
  declare private problem: string | undefined;
  declare private pending: ReadonlyArray<Pending>;
  declare private filters: Filters;
  declare private folded: ReadonlyArray<string>;
  /** The groups folded while something narrows the list. */
  declare private peeked: ReadonlyArray<string>;
  declare private coordinators: ReadonlyArray<Coordinator>;
  declare private claims: ReadonlyArray<BranchClaim>;
  /** What is running for the picked work: its sessions, runs and checks, and why. */
  declare private workers: ReadonlyArray<LiveItem>;
  /** A picked piece the queue doesn't hold, such as one done long ago; `null` when the server has none. */
  declare private lone: Work | null | undefined;
  declare private drafts: ReadonlyMap<WorkId, Draft>;
  declare private errors: ReadonlyMap<WorkId, string>;
  declare private busy: ReadonlySet<WorkId>;
  declare private creating: Creating | undefined;
  declare private linking: ReadonlyMap<
    WorkId,
    { readonly kind: LinkKind; readonly text: string }
  >;

  private readonly marks = new ContextConsumer(this, {
    context: marksContext,
    subscribe: true,
  });
  private readonly homeCoordinator = new ContextConsumer(this, {
    context: homeContext,
    subscribe: true,
  });

  /** The sheet header's place, for New work. */
  private readonly headerSlot = new ContextConsumer(this, {
    context: sheetActionsContext,
    subscribe: true,
  });

  private createError: string | undefined;
  private seenTarget: unknown;
  private reads = 0;
  private landed = 0;
  private asked: WorkId | undefined;
  private tableScroll: number | undefined;
  private entries: ReadonlyMap<string, Row> = new Map();
  private feeding:
    { readonly work: WorkId; readonly fiber: Following } | undefined;

  private readonly table = createRef<GwTable>();
  private readonly tableRows = new TableRows(this.table);

  private readonly picks = new PickedRow<WorkId>(this, {
    sheet: "work",
    param: "work",
    widthKey,
    listLabel: "Work",
    detailLabel: "Work item",
    decode: (raw) => Option.getOrUndefined(decodeWork(raw)),
    // The rows are in the table's own shadow root
    reveal: (id) => void this.tableRows.returnFocus(id, this.tableScroll),
  });

  private readonly shownRows = memoised(
    (queue: Queue | undefined, pending: ReadonlyArray<Pending>) =>
      pending.reduce(
        (rows, each) => applyChange(rows, each.change),
        queue?.rows ?? [],
      ),
  );

  /** The table's rows, again when the queue changes, the time they say does or a coordinator is named or marked. */
  private readonly tabled = memoised(
    (
      rows: ReadonlyArray<Row>,
      _tick: number,
      _coordinators: ReadonlyArray<Coordinator>,
      _marks: Marks | undefined,
    ) => ({
      rows: rowsOf(rows, (id) => this.nameOf(id)),
      entries: new Map(rows.map((row) => [String(row.work.id), row])),
    }),
  );

  private readonly filterSets = memoised(
    (
      rows: ReadonlyArray<Row>,
      coordinators: ReadonlyArray<Coordinator>,
      home: Home,
      marks: Marks | undefined,
    ) =>
      filtersOf(
        [
          ...new Set([
            ...inOrder(coordinators, home).map((found) => found.id),
            ...rows.map((row) => row.work.coordinator),
          ]),
        ],
        (id) => this.nameOf(id),
        marks,
      ),
  );

  private readonly filterValues = memoised((filters: Filters) => ({
    coordinator:
      filters.coordinator === undefined ? [] : [String(filters.coordinator)],
    group: filters.groups.map(String),
  }));

  private readonly columns = columnsOf(
    {
      entry: (row) => this.entries.get(String(row["id"])),
      now: () => Date.now(),
      nameOf: (id) => this.nameOf(id),
      marks: () => this.marks.value,
    },
    (rows, shown) => this.oldestOf(rows, shown),
  );

  constructor() {
    super();
    new Clock(this);
    // The table has the whole width until a piece is open beside it
    this.picks.listAlone = true;
    this.picks.listFallbackRem = 36;
    this.queue = undefined;
    this.older = false;
    this.problem = undefined;
    this.pending = [];
    this.filters = storedFilters();
    this.folded = storedFolded();
    this.peeked = [];
    this.coordinators = [];
    this.claims = [];
    this.workers = [];
    this.lone = undefined;
    this.drafts = new Map();
    this.errors = new Map();
    this.busy = new Set();
    this.creating = undefined;
    this.linking = new Map();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    stop(this.feeding?.fiber);
    this.feeding = undefined;

    const header = this.headerSlot.value;

    if (header !== undefined) render(nothing, header);
  }

  protected override opened(remote: Remote) {
    stop(this.feeding?.fiber);
    this.feeding = undefined;
    this.older = false;
    this.calls.run(remote, this.follow());
    this.calls.run(remote, this.loadCoordinators());
  }

  /** One read of the queue; a slower one that lands after it is dropped. */
  private read() {
    return Effect.suspend(() => {
      const sent = ++this.reads;

      return Effect.flatMap(QueueService, (service) => service.queue()).pipe(
        Effect.map((queue) => {
          if (sent < this.landed) return;

          this.landed = sent;
          this.queue = queue;
          this.problem = undefined;
          this.pending = this.pending.filter(
            (each) => each.settled === undefined || sent <= each.settled,
          );
        }),
      );
    });
  }

  /** The queue once, then again after changes to work and on a timer; a dropped stream reconnects. */
  private follow() {
    return Effect.gen({ self: this }, function* () {
      const work = yield* WorkService.Service;

      const changed = work.changes().pipe(
        Stream.tap((item) => Effect.sync(() => this.take(item))),
        Stream.debounce("500 millis"),
        Stream.map(() => undefined),
      );

      const following = yield* Stream.merge(
        changed,
        Stream.fromSchedule(Schedule.spaced("10 seconds")),
      ).pipe(
        Stream.runForEach(() => this.read()),
        Effect.forkScoped({ startImmediately: true }),
      );

      yield* this.read();

      this.claims = yield* work.claims({});

      yield* Fiber.join(following);
    }).pipe(
      Effect.scoped,
      Effect.tapCause((cause) =>
        Effect.sync(() => {
          if (Cause.pretty(cause).includes("Unknown request tag"))
            this.older = true;
          else
            this.problem = Option.isSome(unauthorized(cause))
              ? "The server refused this page's token. Pair it again."
              : "The server isn't answering. Trying again.";
        }),
      ),
      Effect.sandbox,
      Effect.retry({
        schedule: Schedule.spaced("5 seconds"),
        while: (cause) => !this.older && Option.isNone(unauthorized(cause)),
      }),
      Effect.ignore,
    );
  }

  /** Reads again now, after a change of this page's own. */
  private refresh() {
    const remote = this.remote.value;

    if (remote !== undefined)
      this.calls.run(remote, this.read().pipe(Effect.ignore));
  }

  /** One changed piece, put on its row at once; the next read places it. Claims are read again when it touches work that is picked or holds them (reaching done frees them). */
  private take(item: Work) {
    const { queue } = this;

    if (queue !== undefined)
      this.queue = Struct.assign(queue, {
        rows: queue.rows.map((row) =>
          row.work.id === item.id ? Struct.assign(row, { work: item }) : row,
        ),
      });

    if (this.lone?.id === item.id) this.lone = item;

    if (
      this.picks.selected === item.id ||
      this.claims.some((claim) => claim.work === item.id)
    )
      this.refreshClaims();
  }

  private refreshClaims() {
    const remote = this.remote.value;

    if (remote === undefined) return;

    this.calls.run(
      remote,
      Effect.flatMap(WorkService.Service, (work) => work.claims({})).pipe(
        Effect.tap((claims) =>
          Effect.sync(() => {
            this.claims = claims;
          }),
        ),
        Effect.ignore,
      ),
    );
  }

  private loadCoordinators() {
    return Effect.flatMap(Coordinators.Service, (service) =>
      service.list(),
    ).pipe(
      Effect.tap((list) =>
        Effect.sync(() => {
          this.coordinators = list.filter((found) => found.state === "active");
        }),
      ),
      Effect.ignore,
    );
  }

  /** The workers on the picked work follow its live items, started when it is picked and stopped when another is. */
  private feed(work: WorkId | undefined) {
    if (this.feeding?.work === work) return;

    stop(this.feeding?.fiber);
    this.feeding = undefined;
    this.workers = [];

    const remote = this.remote.value;

    if (remote === undefined || work === undefined) return;

    const current = () => this.feeding?.work === work;

    const loaded = (items: ReadonlyArray<LiveItem>) => {
      if (current()) this.workers = items;
    };

    const changed = (change: LiveChange) => {
      if (current()) this.workers = applyLive(this.workers, change);
    };

    this.feeding = {
      work,
      fiber: follow(
        remote,
        Effect.gen(function* () {
          const live = yield* Live.Service;
          // Changes that land before the snapshot does are applied over it
          const early: Array<LiveChange> = [];
          let listed = false;

          const following = yield* live.changes({ work }).pipe(
            Stream.runForEach((change) =>
              Effect.sync(() =>
                listed ? changed(change) : early.push(change),
              ),
            ),
            Effect.forkScoped({ startImmediately: true }),
          );

          loaded(yield* live.snapshot({ work }));

          for (const change of early) changed(change);

          listed = true;

          yield* Fiber.join(following);
        }),
        () => undefined,
      ),
    };
  }

  /** Reads a picked piece the queue doesn't hold, once per pick. */
  private fetchLone() {
    const id = this.picks.selected;
    const remote = this.remote.value;

    if (id !== this.asked) {
      this.asked = undefined;
      this.lone = undefined;
    }

    if (
      id === undefined ||
      remote === undefined ||
      this.queue === undefined ||
      this.asked === id ||
      this.queue.rows.some((row) => row.work.id === id)
    )
      return;

    this.asked = id;

    this.calls.run(
      remote,
      Effect.flatMap(WorkService.Service, (service) =>
        service.get({ work: id }),
      ).pipe(
        Effect.match({
          onSuccess: (work) => {
            if (this.asked === id) this.lone = work;
          },
          onFailure: () => {
            if (this.asked === id) this.lone = null;
          },
        }),
        Effect.ignoreCause,
      ),
    );
  }

  private nameOf(id: CoordinatorId) {
    return this.coordinators.find((found) => found.id === id)?.name ?? id;
  }

  private filter(patch: Partial<Filters>) {
    this.filters = { ...this.filters, ...patch };
    storage.set(filtersKey, {
      ...(this.filters.coordinator !== undefined && {
        coordinator: this.filters.coordinator,
      }),
      ...(this.filters.groups.length > 0 && { groups: this.filters.groups }),
    });
  }

  private rows() {
    return this.shownRows(this.queue, this.pending);
  }

  private flag(id: WorkId, on: boolean) {
    const next = new Set(this.busy);

    if (on) next.add(id);
    else next.delete(id);

    this.busy = next;
  }

  private fail(id: WorkId, message: string | undefined) {
    const next = new Map(this.errors);

    if (message === undefined) next.delete(id);
    else next.set(id, message);

    this.errors = next;
  }

  /** Runs one change to a piece of work, applies what the server answers, and shows what it refuses. */
  private change(
    work: Work,
    run: (
      service: WorkService.Interface,
    ) => Effect.Effect<Work, StageNotAllowed | WorkNotFound | GoalNotFound>,
    from: From = "button",
    done: () => void = () => undefined,
    failed: () => void = () => undefined,
  ) {
    const remote = this.remote.value;

    if (remote === undefined || this.busy.has(work.id)) return;

    this.flag(work.id, true);
    this.fail(work.id, undefined);

    // A menu has closed, so with the work's detail not showing, the refusal goes in a toast
    const refuse = (message: string) => {
      failed();
      this.fail(work.id, message);

      if (from === "menu" && this.picks.selected !== work.id)
        toast(`${work.title}: ${message}`, { tone: "danger", key: "work" });
    };

    this.calls.run(
      remote,
      Effect.flatMap(WorkService.Service, run).pipe(
        Effect.match({
          onSuccess: (changed) => {
            done();
            this.take(changed);
            this.refresh();
          },
          onFailure: (error) =>
            Match.value(error).pipe(
              Match.tagsExhaustive({
                StageNotAllowed: (refused) =>
                  refuse(
                    `${refused.stage} isn't a stage this work can move to. It has: ${refused.stages.length === 0 ? "none" : refused.stages.join(", ")}.`,
                  ),
                WorkNotFound: () =>
                  refuse("The server no longer has this work."),
                GoalNotFound: () => refuse("That goal no longer exists."),
              }),
            ),
        }),
        Effect.catchCause(() =>
          Effect.sync(() => refuse("The server didn't answer. Try again.")),
        ),
        Effect.ensuring(Effect.sync(() => this.flag(work.id, false))),
      ),
    );
  }

  /** A move, park or done: shown at once, and put back with a word if it fails. */
  private shift(work: Work, change: Change, from: From) {
    if (this.busy.has(work.id) || this.remote.value === undefined) return;

    const pending: Pending = { change, settled: undefined };

    this.pending = [...this.pending, pending];

    this.change(
      work,
      (service) =>
        service.update({
          work: work.id,
          patch:
            change.kind === "move"
              ? { place: change.move }
              : { state: leaves[change.kind].state },
        }),
      from,
      () => {
        pending.settled = this.reads;
      },
      () => {
        this.pending = this.pending.filter((each) => each !== pending);
      },
    );
  }

  /** Saves the title and body, then drops the draft so the saved work shows, and later remote changes aren't masked. */
  private save(work: Work, patch: WorkPatch) {
    this.change(work, (service) =>
      service.update({ work: work.id, patch }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const next = new Map(this.drafts);

            next.delete(work.id);
            this.drafts = next;
          }),
        ),
      ),
    );
  }

  private advance(work: Work, to: Stage | undefined, from: From = "button") {
    this.change(
      work,
      (service) =>
        service.advance(
          to === undefined ? { work: work.id } : { work: work.id, to },
        ),
      from,
    );
  }

  private moveTo(work: Work, stage: Stage, from: From = "button") {
    if (stage !== work.stage) this.advance(work, stage, from);
  }

  private setState(work: Work, state: State, from: From = "button") {
    if (state === work.state) return;

    if (state === "backlog" || state === "done")
      this.shift(
        work,
        { kind: state === "done" ? "done" : "park", work: work.id },
        from,
      );
    else if (state === "todo" && work.state === "done")
      this.shift(work, { kind: "put-back", work: work.id }, from);
    else
      this.change(
        work,
        (service) => service.update({ work: work.id, patch: { state } }),
        from,
      );
  }

  private link(work: Work) {
    const form = this.linking.get(work.id);

    if (form === undefined) return;

    const link = parseLink(form.kind, form.text);

    if (link === undefined) {
      this.fail(
        work.id,
        `That isn't a ${linkKinds.find((found) => found.id === form.kind)?.hint ?? "link"}.`,
      );

      return;
    }

    this.linking = new Map(this.linking).set(work.id, { ...form, text: "" });
    this.change(work, (service) => service.link({ work: work.id, link }));
  }

  private create(form: Creating) {
    const remote = this.remote.value;

    const coordinator =
      this.filters.coordinator ?? this.selected.value?.coordinator;

    if (remote === undefined || coordinator === undefined) return;

    this.createError = undefined;

    this.calls.run(
      remote,
      Effect.flatMap(WorkService.Service, (service) =>
        service.create({
          kind: form.kind,
          title: form.title.trim(),
          stages: form.stages,
          coordinator,
        }),
      ).pipe(
        Effect.match({
          onSuccess: (created) => {
            this.creating = undefined;
            this.asked = created.id;
            this.lone = created;
            this.picks.pick(created.id);
            this.refresh();
          },
          onFailure: (error) => {
            this.createError = Predicate.isTagged(error, "StageNotAllowed")
              ? `${error.stage} isn't allowed here: stages run research, spec, build, review, each once.`
              : "The server didn't take it. Try again.";
            this.requestUpdate();
          },
        }),
        Effect.catchCause(() =>
          Effect.sync(() => {
            this.createError = "The server didn't answer. Try again.";
            this.requestUpdate();
          }),
        ),
      ),
    );
  }

  /** Whether a new item, an edit or a link is typed and not saved. */
  get holdsText() {
    return (
      (this.creating?.title.trim() ?? "") !== "" ||
      this.drafts.size > 0 ||
      [...this.linking.values()].some((form) => form.text.trim() !== "")
    );
  }

  private draftOf(work: Work): Draft {
    return this.drafts.get(work.id) ?? { title: work.title, body: work.body };
  }

  private setDraft(work: Work, part: Partial<Draft>) {
    const next = { ...this.draftOf(work), ...part };
    const drafts = new Map(this.drafts).set(work.id, next);

    // Typed back to what's saved is no draft
    if (next.title === work.title && next.body === work.body)
      drafts.delete(work.id);

    this.drafts = drafts;
  }

  /** A row's menu: its place in the queue, the detail's stage and state controls, its way to Activity and the ID to copy. */
  private menuOf(work: Work): ReadonlyArray<RowAction> {
    // Another device may have moved the work while the menu was open
    const latest = () =>
      this.rows().find((row) => row.work.id === work.id)?.work ?? work;

    const moves = movesOf(this.rows(), work.id);
    const row = this.rows().find((found) => found.work.id === work.id);
    const thread = row && threadUrl(row);

    const move = (
      value: "up" | "top",
      label: string,
    ): ReadonlyArray<RowAction> => {
      const found = moves[value];

      return found === undefined
        ? []
        : [
            {
              value,
              label,
              run: () =>
                this.shift(
                  latest(),
                  { kind: "move", work: work.id, move: found },
                  "menu",
                ),
            },
          ];
    };

    return [
      // First, so it shows without scrolling: it's how a waiting row is answered
      ...(thread === undefined
        ? []
        : [
            {
              value: "thread",
              label: "Open Inbox thread",
              run: () => openOutside(thread),
            },
          ]),
      ...(this.busy.has(work.id)
        ? []
        : [
            ...move("up", "Move up"),
            ...move("top", "Move to the top"),
            ...(work.state === "backlog" || work.state === "done"
              ? []
              : [
                  {
                    value: "park",
                    label: "Park (to the backlog)",
                    run: () => this.setState(latest(), "backlog", "menu"),
                  },
                ]),
            ...(work.state === "done"
              ? []
              : [
                  {
                    value: "done",
                    label: "Mark done",
                    run: () => this.setState(latest(), "done", "menu"),
                  },
                ]),
            ...(row?.group === "done"
              ? [
                  {
                    value: "put-back",
                    label: "Put back",
                    run: () => this.setState(latest(), "todo", "menu"),
                  },
                ]
              : []),
            {
              value: "advance",
              label: "Next stage",
              run: () => this.advance(latest(), undefined, "menu"),
            },
            ...work.stages.map((stage) => ({
              value: `stage:${stage}`,
              label: stage,
              group: "Move to stage",
              checked: work.stage === stage,
              run: () => this.moveTo(latest(), stage, "menu"),
            })),
            ...states.map((state) => ({
              value: `state:${state}`,
              label: stateLabel[state],
              group: "State",
              checked: work.state === state,
              run: () => this.setState(latest(), state, "menu"),
            })),
          ]),
      {
        value: "activity",
        label: "Open in Activity",
        run: () => this.openActivity(work),
      },
      {
        value: "copy-id",
        label: "Copy ID",
        run: () => void copy(work.id, "the work's ID"),
      },
    ];
  }

  /** A row's menu, which the table asks for as it needs it. */
  private readonly menu = (row: TableRow): ReadonlyArray<MenuItem> => {
    const entry = this.entries.get(String(row["id"]));

    return entry === undefined
      ? []
      : this.menuOf(entry.work).map(({ run: _run, ...item }) => item);
  };

  private readonly onRowMenu = (
    event: CustomEvent<{ value: string; item: string }>,
  ) => {
    const entry = this.entries.get(event.detail.value);

    if (entry !== undefined)
      this.menuOf(entry.work)
        .find((action) => action.value === event.detail.item)
        ?.run();
  };

  private readonly onRowPress = (event: CustomEvent<{ value: string }>) => {
    const id = Option.getOrUndefined(decodeWork(event.detail.value));

    if (id === undefined) return;

    this.tableScroll = this.picks.narrow
      ? this.tableRows.scroller()?.scrollTop
      : undefined;
    this.picks.pick(id);
  };

  /** The table's search, filters and folding are its own: what stays of them is kept here. */
  private readonly onTableChange = (event: Event) => {
    const table = this.table.value;

    // A select's `change` comes through the table too
    if (table === undefined || event.composedPath()[0] !== table) return;

    const next: Filters = {
      query: table.query,
      coordinator: Option.getOrUndefined(
        Schema.decodeUnknownOption(CoordinatorId)(
          table.filterValues["coordinator"]?.[0],
        ),
      ),
      groups: groups.filter((group) =>
        table.filterValues["group"]?.includes(group),
      ),
    };

    if (JSON.stringify(next) !== JSON.stringify(this.filters)) {
      this.peeked = [];
      this.filter(next);
    } else if (narrowing(this.filters)) this.peeked = table.toggledGroups;
    else {
      this.folded = table.toggledGroups;
      storage.set(foldedKey, this.folded);
    }
  };

  /** How long the oldest of the rows nobody is on has been so, beside their heading. */
  private oldestOf(rows: ReadonlyArray<TableRow>, shown?: Node | string) {
    if (rows[0]?.["group"] !== "nobody") return undefined;

    const found = oldest(
      rows.flatMap((row) => this.entries.get(String(row["id"])) ?? []),
      Date.now(),
    );

    if (found === undefined) return undefined;

    const node =
      shown instanceof HTMLElement ? shown : document.createElement("span");

    node.textContent = `oldest ${found}`;

    return node;
  }

  private openActivity(work: Work) {
    this.open.value?.open({ area: "live", params: { work: work.id } });
  }

  private openChat(coordinator: CoordinatorId, session?: Row["session"]) {
    const open = this.open.value;

    open?.leaveThen(() => {
      this.selected.value?.select(coordinator);

      if (session !== undefined) this.selected.value?.selectSession(session);

      open.open("chat");
    });
  }

  private newWork() {
    const form = this.creating;

    if (form === undefined) return nothing;

    const set = (part: Partial<Creating>) => {
      this.creating = { ...form, ...part };
    };

    return html`<div class="new" data-create>
      <gw-input
        label="Title"
        data-field="new-title"
        .value=${form.title}
        @input=${(event: Event) => set({ title: valueOf(event) })}
      ></gw-input>
      <div class="actions">
        <gw-select
          size="small"
          label="Kind"
          data-field="new-kind"
          .value=${form.kind}
          .options=${kinds.map((kind) => ({ value: kind, label: kind }))}
          @change=${(event: Event) => {
            const kind = kinds.find((found) => found === valueOf(event));

            if (kind !== undefined) set({ kind });
          }}
        ></gw-select>
        ${allStages.map(
          (stage) =>
            html`<gw-checkbox
              label=${stage}
              data-new-stage=${stage}
              ?checked=${form.stages.includes(stage)}
              @change=${(event: Event) =>
                set({
                  stages: allStages.filter((each) =>
                    each === stage
                      ? checkedOf(event)
                      : form.stages.includes(each),
                  ),
                })}
            ></gw-checkbox>`,
        )}
      </div>
      ${
        this.createError === undefined
          ? nothing
          : html`<gw-alert tone="danger" data-create-error
              >${this.createError}</gw-alert
            >`
      }
      <div class="actions">
        <gw-button
          size="small"
          data-create-submit
          ?disabled=${form.title.trim() === ""}
          @click=${() => this.create(form)}
          >Create</gw-button
        >
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          @click=${() => {
            this.creating = undefined;
          }}
          >Cancel</gw-button
        >
      </div>
    </div>`;
  }

  private headerView() {
    return html`<gw-button
      size="small"
      appearance="outlined"
      variant="neutral"
      data-new
      @click=${() => {
        this.createError = undefined;
        this.creating = this.creating === undefined ? emptyCreating : undefined;

        // The form is over the list, which a piece's own page hides
        if (this.picks.narrow) this.picks.back();
      }}
      >New work</gw-button
    >`;
  }

  /** A link as it reads; a pull request's or issue's opens in the app. */
  private linkLabel(link: Link) {
    const item = linkItem(link);

    return item === undefined
      ? linkText(link)
      : itemLink(item, linkText(link), (url) =>
          this.open.value?.open({
            area: "pull-requests",
            params: { item: url },
          }),
        );
  }

  /** What is running for the work, each with why it is, or that nothing is. */
  private workersOf(work: Work, now: number) {
    return html`<gw-card heading="Who's on it" level="3" data-workers>
      ${
        this.workers.length === 0
          ? html`<p class="quiet" data-empty="workers">
              Nothing is running on this work.
            </p>`
          : html`<ul class="workers">
              ${repeat(
                this.workers,
                (item) => keyOf(item),
                (item) =>
                  html`<li data-worker=${keyOf(item)} data-why=${item.why}>
                    ${LiveItem.match(item, {
                      Session: (found) =>
                        html`<gw-chip size="xs" tone="accent"
                            >${found.role}</gw-chip
                          >
                          <span class="quiet"
                            >${since(DateTime.toEpochMillis(item.since), now)}</span
                          >
                          <strong
                            >${found.title === "" ? found.role : found.title}</strong
                          >
                          <span class="quiet">${stateWords(found)}</span>`,
                      Run: (found) =>
                        html`<gw-chip size="xs" tone="info">Run</gw-chip>
                          <span class="quiet"
                            >${since(DateTime.toEpochMillis(item.since), now)}</span
                          >
                          <strong>${found.automation}</strong>`,
                      Check: (found) =>
                        html`<gw-chip size="xs">Check</gw-chip>
                          <span class="quiet"
                            >${since(DateTime.toEpochMillis(item.since), now)}</span
                          >
                          <strong>${found.name}</strong>`,
                    })}
                    ${
                      LiveItem.guards.Session(item)
                        ? html`<gw-button
                            size="xs"
                            appearance="outlined"
                            variant="neutral"
                            data-worker-chat
                            @click=${() =>
                              this.openChat(work.coordinator, item.session)}
                            >Open agent</gw-button
                          >`
                        : nothing
                    }
                    <span class="quiet grow">${item.why}</span>
                  </li>`,
              )}
            </ul>`
      }
    </gw-card>`;
  }

  /** Why the queue has the row where it does, and what's written about it. */
  private seen(row: Row, now: number) {
    const chip = chipOf(row, now);
    const said = saidOf(row, now, (id) => this.nameOf(id));

    return html`<gw-card heading="Upkeep sees" level="3" data-seen>
        <ul class="sees">
          ${
            row.reasons.length === 0
              ? html`<li>
                  <gw-chip size="xs" tone=${chip.tone}>${chip.words}</gw-chip>
                </li>`
              : row.reasons.map(
                  (reason, index) =>
                    html`<li>
                      <gw-chip
                        size="xs"
                        tone=${index === 0 ? chip.tone : "neutral"}
                        >${reasonWords(reason, now)}</gw-chip
                      >
                      <span class="quiet">${reasonDetail(reason)}</span>
                      ${
                        Reason.guards.Held(reason)
                          ? html`<gw-button
                              size="xs"
                              appearance="outlined"
                              variant="neutral"
                              @click=${() =>
                                this.open.value?.open({
                                  area: "decisions",
                                  params: { held: reason.held },
                                })}
                              >Open in Decisions</gw-button
                            >`
                          : nothing
                      }
                    </li>`,
                )
          }
        </ul>
        <p class="quiet">
          Last change ${ago(DateTime.toEpochMillis(row.work.updatedAt), now)},
          ${DateTime.toDate(row.work.updatedAt).toLocaleDateString(undefined, {
            day: "numeric",
            month: "short",
          })}
        </p>
        ${
          row.threadDone === undefined
            ? nothing
            : html`<p class="quiet">Its Inbox thread is finished.</p>`
        }
      </gw-card>
      ${
        said === undefined
          ? nothing
          : html`<gw-card heading="Written about it" level="3">
              <p class="said" ?data-faded=${said.faded}>
                ${saidIcon}<span>${said.lead}: “${said.text}”</span>
              </p>
              ${
                said.next === undefined
                  ? nothing
                  : html`<p class="quiet">Next: ${said.next}</p>`
              }
              ${
                said.until === undefined
                  ? nothing
                  : html`<p class="quiet">
                      Until ${DateTime.toDate(said.until).toLocaleDateString()}
                    </p>`
              }
            </gw-card>`
      }`;
  }

  /** Close or Back, where the piece is in its group, and the ones either side. */
  private head(row: Row, rows: ReadonlyArray<Row>) {
    const shown = matching(rows, this.filters, (id) => this.nameOf(id));
    const at = shown.findIndex((each) => each.work.id === row.work.id);
    const group = shown.filter((each) => each.group === row.group);

    const step = (label: string, to: Row | undefined) =>
      html`<gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        data-step=${label.toLowerCase()}
        ?disabled=${to === undefined}
        @click=${() => {
          if (to !== undefined) this.picks.pick(to.work.id);
        }}
        >${label}</gw-button
      >`;

    return html`<div class="head">
      ${
        this.picks.narrow
          ? this.picks.backButton("Back to the work")
          : html`<gw-button
              size="small"
              appearance="outlined"
              variant="neutral"
              data-action="close"
              @click=${() => this.picks.back()}
              >Close</gw-button
            >`
      }
      <span class="quiet position"
        >${
          at === -1
            ? groupLabel[row.group]
            : `${groupLabel[row.group]} · ${group.indexOf(row) + 1} of ${group.length}`
        }</span
      >
      ${step("Previous", at <= 0 ? undefined : shown[at - 1])}
      ${step("Next", at === -1 ? undefined : shown[at + 1])}
    </div>`;
  }

  private detail(row: Row, rows: ReadonlyArray<Row>, now: number) {
    const { work } = row;
    const draft = this.draftOf(work);
    const busy = this.busy.has(work.id);
    const error = this.errors.get(work.id);

    const form = this.linking.get(work.id) ?? {
      kind: "issue" as const,
      text: "",
    };

    const held = this.claims.filter((claim) => claim.work === work.id);
    const dirty = draft.title !== work.title || draft.body !== work.body;
    const { pull } = row;

    const action = (
      label: string,
      data: string,
      run: () => void,
      disabled = false,
    ) =>
      html`<gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        data-action=${data}
        ?disabled=${disabled}
        @click=${run}
        >${label}</gw-button
      >`;

    const inbox = threadUrl(row);

    return html`<div
      class="details"
      data-detail=${work.id}
      data-row=${`detail:${work.id}`}
    >
      ${this.head(row, rows)}
      <div class="page-title">
        <h2>${work.title}</h2>
        ${
          work.stale
            ? html`<gw-chip size="small" tone="warning" data-stale-chip
                >Go back to it</gw-chip
              >`
            : nothing
        }
      </div>
      <p class="quiet ident" data-ident>
        ${withMark(
          markFor(
            this.marks.value,
            work.coordinator,
            this.nameOf(work.coordinator),
          ),
          this.nameOf(work.coordinator),
        )}
        · ${work.kind} · ${work.stage ?? "no stage"} ·
        ${stateLabel[work.state]}${work.repos.map(
          (repo) =>
            html` · ${withMark(markFor(this.marks.value, repo, repo), repo)}`,
        )}
        · ${work.id}
      </p>
      <div class="actions">
        ${
          work.state === "done"
            ? nothing
            : html`<gw-button
                size="small"
                data-action="done"
                ?disabled=${busy}
                @click=${() => this.setState(work, "done")}
                >Mark done</gw-button
              >`
        }
        ${
          row.group === "done"
            ? action(
                "Put back",
                "put-back",
                () => this.setState(work, "todo"),
                busy,
              )
            : nothing
        }
        ${
          work.state === "done" || work.state === "backlog"
            ? nothing
            : action("Park", "park", () => this.setState(work, "backlog"), busy)
        }
        ${
          inbox === undefined
            ? nothing
            : action("Inbox thread", "thread", () => openOutside(inbox))
        }
        ${
          pull === undefined
            ? nothing
            : action("Pull request", "pull", () =>
                this.open.value?.open({
                  area: "pull-requests",
                  params: {
                    item: `https://github.com/${pull.repo}/pull/${pull.number}`,
                  },
                }),
              )
        }
        ${
          row.session === undefined
            ? nothing
            : action("Open agent", "agent", () =>
                this.openChat(work.coordinator, row.session),
              )
        }
        ${action("Ask coordinator", "coordinator", () =>
          this.openChat(work.coordinator),
        )}
      </div>
      ${
        error === undefined
          ? nothing
          : html`<gw-alert tone="danger" data-error>${error}</gw-alert>`
      }
      ${this.seen(row, now)} ${this.workersOf(work, now)}
      ${
        work.body === ""
          ? nothing
          : html`<gw-card heading="What it is" level="3">
              <p class="body" data-body>${work.body}</p>
            </gw-card>`
      }
      <gw-card heading="Stages" level="3">
        <div class="stages" data-stages>
          ${work.stages.map(
            (stage) =>
              html`<gw-chip
                size="small"
                tone=${work.stage === stage ? "accent" : "neutral"}
                data-stage=${stage}
                ?data-current=${work.stage === stage}
                >${stage}</gw-chip
              >`,
          )}
          <gw-button
            size="small"
            appearance="outlined"
            variant="neutral"
            data-advance
            ?disabled=${busy}
            @click=${() => this.advance(work, undefined)}
            >Advance</gw-button
          >
        </div>
        <div class="actions">
          <gw-select
            size="small"
            label="Move to stage"
            data-field="stage"
            .value=${work.stage ?? ""}
            .options=${allStages.map((stage) => ({ value: stage, label: stage }))}
            @change=${(event: Event) => {
              const stage = allStages.find((found) => found === valueOf(event));

              if (stage !== undefined) this.moveTo(work, stage);
            }}
          ></gw-select>
          <gw-select
            size="small"
            label="State"
            data-field="state"
            .value=${work.state}
            .options=${states.map((state) => ({ value: state, label: stateLabel[state] }))}
            @change=${(event: Event) => {
              const state = states.find((found) => found === valueOf(event));

              if (state !== undefined) this.setState(work, state);
            }}
          ></gw-select>
        </div>
        <p class="quiet" data-flow>
          Research ${work.flow.research};
          ${work.flow.agents === "one" ? "one agent" : "separate agents"};
          ${work.flow.review ? "with a review" : "no review"};
          ${work.flow.push === "push" ? "push" : "commit only"}
        </p>
      </gw-card>
      <gw-card heading="Links" level="3">
        <ul class="links" data-links>
          ${work.links.map(
            (link) =>
              html`<li>
                <span>${this.linkLabel(link)}</span>
                <gw-button
                  size="xs"
                  appearance="outlined"
                  variant="neutral"
                  data-unlink
                  ?disabled=${busy}
                  @click=${() =>
                    this.change(work, (service) =>
                      service.unlink({ work: work.id, link }),
                    )}
                  >Unlink</gw-button
                >
              </li>`,
          )}
        </ul>
        <div class="actions">
          <gw-select
            size="small"
            label="Link a"
            data-field="link-kind"
            .value=${form.kind}
            .options=${linkKinds.map((found) => ({ value: found.id, label: found.label }))}
            @change=${(event: Event) => {
              const kind = linkKinds.find(
                (found) => found.id === valueOf(event),
              );

              if (kind !== undefined)
                this.linking = new Map(this.linking).set(work.id, {
                  ...form,
                  kind: kind.id,
                });
            }}
          ></gw-select>
          <gw-input
            class="grow"
            size="small"
            label="Link"
            data-field="link-text"
            placeholder=${linkKinds.find((found) => found.id === form.kind)?.hint ?? ""}
            .value=${form.text}
            @input=${(event: Event) =>
              (this.linking = new Map(this.linking).set(work.id, {
                ...form,
                text: valueOf(event),
              }))}
          ></gw-input>
          <gw-button
            size="small"
            data-link
            ?disabled=${busy || form.text.trim() === ""}
            @click=${() => this.link(work)}
            >Link</gw-button
          >
        </div>
      </gw-card>
      <gw-card heading="Inbox thread" level="3" data-thread>
        ${
          (row.thread ?? work.thread) === undefined
            ? html`<p class="quiet">No Inbox thread for this work.</p>`
            : html`<gw-copy
                label="Inbox thread"
                value=${row.thread ?? work.thread ?? ""}
                data-thread-id
              ></gw-copy>`
        }
      </gw-card>
      ${
        held.length === 0
          ? nothing
          : html`<gw-card heading="Branches" level="3">
              <ul class="links" data-claims>
                ${held.map(
                  (claim) =>
                    html`<li data-claim>
                      Holds ${claim.repo}@${claim.branch} since
                      ${DateTime.formatIso(claim.since)}
                    </li>`,
                )}
              </ul>
            </gw-card>`
      }
      <gw-expansion heading="Edit" data-edit>
        <div class="details">
          <gw-input
            label="Title"
            data-field="title"
            .value=${draft.title}
            @input=${(event: Event) => this.setDraft(work, { title: valueOf(event) })}
          ></gw-input>
          <gw-input
            label="Body"
            multiline
            rows="4"
            data-field="body"
            .value=${draft.body}
            @input=${(event: Event) => this.setDraft(work, { body: valueOf(event) })}
          ></gw-input>
          <div class="actions">
            <gw-button
              size="small"
              data-save
              ?disabled=${busy || !dirty || draft.title.trim() === ""}
              @click=${() =>
                this.save(work, {
                  title: draft.title.trim(),
                  body: draft.body,
                })}
              >Save</gw-button
            >
          </div>
        </div>
      </gw-expansion>
      <div class="actions">
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          data-now
          @click=${() => this.openActivity(work)}
          >Open in Activity</gw-button
        >
      </div>
    </div>`;
  }

  /** A jump here picks the piece, or filters to a coordinator. */
  private jumped() {
    const target = this.open.value?.target;

    if (target === this.seenTarget) return;

    this.seenTarget = target;

    const asked = target?.area === "work" ? target.params : undefined;

    // From the right column: this coordinator's work
    if (asked?.work === undefined) {
      if (asked?.coordinator !== undefined)
        this.filter({ ...noFilters, coordinator: asked.coordinator });

      return;
    }

    const wanted = asked.work;

    this.picks.pick(wanted);
    void this.updateComplete.then(() =>
      this.tableRows.returnFocus(wanted, undefined),
    );
  }

  protected override updated(changed: PropertyValues) {
    super.updated(changed);
    this.jumped();
    this.feed(this.picks.selected);
    this.fetchLone();
    this.dataset["load"] =
      this.queue === undefined && !this.older ? "loading" : "ready";
    this.dataset["coordinator"] = this.filters.coordinator ?? "";
    this.dataset["groups"] = this.filters.groups.join(",");
    this.dataset["query"] = this.filters.query;
    this.dataset["folded"] = (
      narrowing(this.filters) ? this.peeked : this.folded
    ).join(",");

    const header = this.headerSlot.value;

    // It updates once more after the sheet has gone to another area
    if (header !== undefined && this.isConnected)
      render(this.older ? nothing : this.headerView(), header, { host: this });
  }

  private list(rows: ReadonlyArray<Row>, now: number) {
    if (this.older)
      return html`<gw-empty-state
        class="empty"
        data-empty="older"
        heading="No queue on this server"
        >The server is older than this page. Update it to see the
        work.</gw-empty-state
      >`;

    if (this.queue === undefined)
      return html`<gw-skeleton-lines
        lines="6"
        data-empty
        aria-busy="true"
      ></gw-skeleton-lines>`;

    if (rows.length === 0)
      return html`<gw-empty-state class="empty" data-empty heading="No work yet"
        >Work the coordinators start shows here.</gw-empty-state
      >`;

    const table = this.tabled(
      rows,
      Math.floor(now / 15_000),
      this.coordinators,
      this.marks.value,
    );

    this.entries = table.entries;

    return html`<gw-table
      ${ref(this.table)}
      label="Work"
      row-key="id"
      group="group"
      contained
      fill
      pressable-rows
      current-row=${this.picks.selected ?? ""}
      search="always"
      search-label="Title, who, kind, repo, id"
      filters-label="Work filters"
      count-label="{count} pieces"
      clear-label="Clear filters"
      empty-label="No work yet"
      no-match-label="No work matches"
      no-filter-match-label="No work matches"
      .columns=${this.columns}
      .rows=${table.rows}
      .menu=${this.menu}
      .filters=${this.filterSets(
        rows,
        this.coordinators,
        this.homeCoordinator.value,
        this.marks.value,
      )}
      .filterValues=${this.filterValues(this.filters)}
      .query=${this.filters.query}
      .toggledGroups=${narrowing(this.filters) ? this.peeked : this.folded}
      @change=${this.onTableChange}
      @row-press=${this.onRowPress}
      @menu-select=${this.onRowMenu}
    ></gw-table>`;
  }

  override render() {
    const now = Date.now();
    const rows = this.rows();
    const picked = this.picks.selected;

    const row =
      picked === undefined
        ? undefined
        : (rows.find((found) => found.work.id === picked) ??
          (this.lone?.id === picked
            ? {
                work: this.lone,
                group: Match.value(this.lone.state).pipe(
                  Match.when("done", () => "done" as const),
                  Match.when("backlog", () => "backlog" as const),
                  Match.orElse(() => "queued" as const),
                ),
                reasons: [],
                on: [],
                since: this.lone.updatedAt,
              }
            : undefined));

    const list = html`${
      this.problem === undefined
        ? nothing
        : html`<gw-alert tone="warning" data-problem>${this.problem}</gw-alert>`
    }
    ${
      this.queue?.inbox === "unknown"
        ? html`<gw-alert tone="warning" data-inbox-unknown
            >The Inbox can't be seen, so no thread counts as waiting.</gw-alert
          >`
        : nothing
    }
    ${this.newWork()} ${this.list(rows, now)}`;

    const detail =
      picked === undefined
        ? html``
        : row !== undefined
          ? this.detail(row, rows, now)
          : this.lone === null
            ? html`<gw-empty-state
                class="empty"
                heading="That work isn't there"
                data-empty="missing"
                ><gw-button
                  size="small"
                  appearance="outlined"
                  variant="neutral"
                  @click=${() => this.picks.back()}
                  >Back to the list</gw-button
                ></gw-empty-state
              >`
            : html`<gw-skeleton-lines
                lines="6"
                aria-busy="true"
              ></gw-skeleton-lines>`;

    return this.picks.render(list, detail);
  }
}

if (customElements.get("upkeep-work") === undefined)
  customElements.define("upkeep-work", WorkSheet);
