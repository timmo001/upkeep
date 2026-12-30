/**
 * The Work sheet, `<upkeep-work>`, a wide sheet (about three quarters of the
 * window up to a cap, and the whole window on a narrow one) still over it:
 * the work on the left, the picked piece on the right, and on a narrow screen
 * the list alone with the piece as a page of its own.
 *
 * The left pane is a list or a board, switched at its top and kept on this
 * device. The list holds every piece of work in a compact row (title, kind,
 * its stage, state, coordinator and how long since it changed), grouped by
 * project and goal under headings that stay in view and fold, with work that
 * has no goal last. The board has a column for each state with how many it
 * holds, and a compact card for each piece of work (title, kind, stage,
 * coordinator, age): with nothing picked it takes the whole sheet, picking a
 * card opens the piece beside it and the board narrows to make room (its
 * columns scroll across), and on a narrow screen its columns scroll across
 * with one almost a screen wide. Above either are a search of titles and ids,
 * the coordinator, the five state chips with how many each would show (with
 * one on, the board has only that state's column), the kind and the
 * repository, kept on this device (the search starts empty). Both draw from
 * one memoised model: the tree is loaded once with `work.projects`,
 * `work.goals` and `work.list`, then `work.changes` is applied one piece of
 * work at a time through `applyWork`, so a change moves one row or card and
 * nothing refetches or polls.
 *
 * The picked piece's side has its body, its own stages with Advance and a move
 * to another, its state, its links, the workers on it and why they are
 * running (`live.snapshot` and `live.changes` for that work, so they change
 * as they start and end), its Inbox thread and its branch claims, and can be
 * edited, moved on, linked and unlinked. Starting work is the coordinator's,
 * never the dashboard's. A jump here (`open({ area: "work", params })`) picks
 * the piece in either view. It is in the address (`work`), so on a narrow
 * screen, or over a board, Back, the chevron and Escape return to the list or
 * board.
 */
import { CoordinatorId, type GoalId, RepoSlug, WorkId } from "@upkeep/api/ids";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { type LiveChange, LiveItem } from "@upkeep/api/live/Schema";
import * as Live from "@upkeep/api/live/Service";
import { unauthorized } from "@upkeep/api/remote";
import type {
  BranchClaim,
  Goal,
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
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import {
  DateTime,
  Effect,
  Fiber,
  Match,
  Option,
  Predicate,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { css, html, nothing, type PropertyValues } from "lit";
import { repeat } from "lit/directives/repeat.js";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-copy.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { phCaretDown, phCaretRight } from "../icons.ts";
import { applyChange, keyOf } from "../live/apply.ts";
import {
  follow,
  type Following,
  memoised,
  since,
  stop,
  Clock,
} from "../live/support.ts";
import {
  moreButton,
  moreStyles,
  type RowAction,
  RowMenu,
} from "../row-menu.ts";
import { checkedOf, Sheet, valueOf } from "../search/sheet.ts";
import { copy } from "../sessions/actions.ts";
import { stateWords } from "../sessions/nav.ts";
import { itemLink } from "../shell/item-link.ts";
import { MasterDetail, masterDetailStyles } from "../shell/master-detail.ts";
import type { Remote } from "../shell/remote.ts";
import { ContextConsumer } from "@lit/context";
import { inOrder } from "../shell/order.ts";
import { homeContext } from "../shell/home.ts";
import { boardStep, isBoardKey } from "./board.ts";
import {
  linkItem,
  linkKinds,
  type LinkKind,
  linkText,
  parseLink,
} from "./link.ts";
import {
  applyWork,
  buildTree,
  columnsOf,
  countsOf,
  everyWork,
  type Filter,
  filtersSet,
  needsGoals,
  noFilter,
  shown,
  stateLabel,
  states,
  type Tree,
} from "./tree.ts";

const kinds: ReadonlyArray<Kind> = ["task", "bug", "feature", "research"];

/** Where a change was asked for: a control that stays, or a row's menu, which has closed. */
type From = "button" | "menu";

const allStages: ReadonlyArray<Stage> = ["research", "spec", "build", "review"];

const everything = "all";

const storage = getStorage();

const filtersKey = "upkeep.work.filters";
const foldedKey = "upkeep.work.folded";
const viewKey = "upkeep.work.view";
const widthKey = "upkeep.work.list.width";

const views = ["list", "board"] as const;

type View = (typeof views)[number];

const viewOptions = [
  { value: "list", label: "List" },
  { value: "board", label: "Board" },
] satisfies ReadonlyArray<{ value: View; label: string }>;

const storedView = (): View =>
  Option.getOrElse(
    Schema.decodeUnknownOption(Schema.Literals(views))(storage.get(viewKey)),
    () => "list",
  );

/** What stays of the filters on this device: not the search, which starts empty. */
const Stored = Schema.Struct({
  coordinator: Schema.optionalKey(CoordinatorId),
  states: Schema.optionalKey(Schema.Array(Schema.Literals(states))),
  kind: Schema.optionalKey(Schema.Literals(kinds)),
  repo: Schema.optionalKey(RepoSlug),
});

const storedFilters = (): Filter => {
  const found = Schema.decodeUnknownOption(Stored)(storage.get(filtersKey));

  return Option.isNone(found)
    ? noFilter
    : {
        ...noFilter,
        coordinator: found.value.coordinator,
        states: found.value.states ?? [],
        kind: found.value.kind,
        repo: found.value.repo,
      };
};

const storedFolded = () =>
  Option.getOrElse(
    Schema.decodeUnknownOption(Schema.Array(Schema.String))(
      storage.get(foldedKey),
    ),
    () => [],
  );

const decodeWork = Schema.decodeUnknownOption(WorkId);

/** The group of work with no goal. */
const looseId = "loose";

/** What is typed into one piece of work's editor. */
interface Draft {
  readonly title: string;
  readonly body: string;
}

interface Creating {
  readonly title: string;
  readonly kind: Kind;
  readonly stages: ReadonlyArray<Stage>;
  readonly goal: GoalId | undefined;
}

const options = (list: ReadonlyArray<{ value: string; label: string }>) => list;

const emptyCreating: Creating = {
  title: "",
  kind: "task",
  stages: ["build"],
  goal: undefined,
};

const stateTone = {
  backlog: "neutral",
  todo: "important",
  "in-progress": "info",
  review: "accent",
  done: "success",
} as const satisfies Record<State, string>;

const ago = (work: Work, now: number) => {
  const found = since(DateTime.toEpochMillis(work.updatedAt), now);

  return found === "now" ? "now" : found;
};

export class WorkSheet extends Sheet {
  static override readonly properties = {
    tree: { state: true },
    loaded: { state: true },
    problem: { state: true },
    filters: { state: true },
    folded: { state: true },
    layout: { state: true },
    coordinators: { state: true },
    claims: { state: true },
    workers: { state: true },
    drafts: { state: true },
    errors: { state: true },
    busy: { state: true },
    creating: { state: true },
    filtersOpen: { state: true },
    linking: { state: true },
  };

  static override readonly styles = [
    masterDetailStyles,
    moreStyles,
    css`
      .item {
        grid-template-columns: minmax(0, 1fr) auto auto;
        grid-template-areas:
          "title state more"
          "meta meta meta";
      }

      @container (width >= 34rem) {
        .item {
          grid-template-columns:
            minmax(8rem, 1fr) 5rem 5.5rem 6.5rem minmax(4rem, 7rem)
            2.5rem auto;
          grid-template-areas: "title kind stage state coordinator age more";
        }
      }

      .item > [data-menu-trigger] {
        grid-area: more;
      }

      .item .open {
        grid-area: title;
      }

      .item .kind {
        grid-area: kind;
      }

      .item .stage {
        grid-area: stage;
      }

      .item .state {
        grid-area: state;
        justify-self: end;
      }

      .item .coordinator {
        grid-area: coordinator;
      }

      .item .age {
        grid-area: age;
        text-align: end;
      }

      .item .meta {
        display: flex;
        grid-area: meta;
        gap: var(--gw-space-2);
        align-items: center;
        min-width: 0;
        padding-block-end: var(--gw-space-1);
      }

      .item .kind,
      .item .stage,
      .item .coordinator,
      .item .age {
        display: none;
      }

      @container (width >= 34rem) {
        .item .kind,
        .item .stage,
        .item .coordinator,
        .item .age {
          display: block;
        }

        .item .meta {
          display: none;
        }
      }

      .item[data-stale] .title::after,
      .card[data-stale] .title::after {
        content: " ·";
        color: var(--gw-color-text-warning, var(--gw-color-text-secondary));
      }

      .bar > gw-segmented {
        flex: none;
      }

      .bar > gw-input[data-filter="query"] {
        flex: 1 1 8rem;
      }

      .bar > .tally > .line {
        flex: 1 1 auto;
        justify-content: space-between;
      }

      /* A narrow list keeps the view switch, the search and the tally, and folds the rest behind one Filters button that says how many are set */
      .bar .fold {
        display: none;
      }

      .fold gw-chip {
        margin-inline-start: var(--gw-space-1);
      }

      @container (width < 34rem) {
        .bar .fold {
          display: inline-flex;
        }

        .bar:not([data-filters-open]) .secondary {
          display: none;
        }
      }

      .ident {
        overflow-wrap: anywhere;
        white-space: normal;
      }

      /* The board scrolls across, and down, as one: a column's heading stays in view over its cards */
      .list > .scroll[data-board] {
        overflow: auto;
        scroll-snap-type: x proximity;
      }

      .board {
        display: flex;
        gap: var(--gw-space-3);
        align-items: stretch;
        box-sizing: border-box;
        min-block-size: 100%;
        padding: var(--gw-space-1) var(--gw-space-3) var(--gw-space-4);
      }

      .column {
        display: flex;
        flex: 1 0 14rem;
        flex-direction: column;
        gap: var(--gw-space-2);
        min-width: 14rem;
      }

      @container (width < 34rem) {
        .column {
          flex: 0 0 min(85cqw, 20rem);
          scroll-snap-align: start;
        }
      }

      .column > ul {
        display: grid;
        gap: var(--gw-space-2);
      }

      .column-heading {
        position: sticky;
        inset-block-start: 0;
        z-index: 1;
        display: flex;
        gap: var(--gw-space-2);
        align-items: center;
        justify-content: space-between;
        padding: var(--gw-space-1) var(--gw-space-2);
        font-size: var(--gw-font-size-s);
        font-weight: var(--gw-font-weight-strong);
        color: var(--gw-color-text-secondary);
        background: var(--gw-color-surface-overlay);
        border-radius: var(--gw-radius-control);
      }

      .nothing {
        padding: var(--gw-space-2);
        text-align: center;
      }

      .card {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: var(--gw-space-1);
        align-items: start;
        min-width: 0;
        padding: var(--gw-space-1) var(--gw-space-2) var(--gw-space-2);
        cursor: pointer;
        background: var(--gw-color-surface-raised);
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-panel);
      }

      .card:hover {
        background: var(--gw-color-fill-neutral-hovered);
      }

      .card[aria-current="true"] {
        background: var(--gw-color-fill-accent-quiet);
      }

      .card:has(.open:focus-visible) {
        outline: var(--gw-focus-width) solid var(--gw-color-focus);
        outline-offset: calc(-1 * var(--gw-focus-width));
      }

      .card .title {
        display: -webkit-box;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
        line-clamp: 2;
        white-space: normal;
        overflow-wrap: anywhere;
      }

      .card .meta {
        display: flex;
        grid-column: 1 / -1;
        gap: var(--gw-space-2);
        align-items: center;
        min-width: 0;
      }

      .new {
        display: grid;
        gap: var(--gw-space-3);
        padding: var(--gw-space-3);
        border-block-end: var(--gw-border-width) solid
          var(--gw-color-border-quiet);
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
      .workers li {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
        overflow-wrap: anywhere;
      }

      .grow {
        flex: 1 1 12rem;
        min-width: 0;
      }
    `,
  ];

  declare private tree: Tree;
  declare private loaded: boolean;
  declare private problem: string | undefined;
  declare private filters: Filter;
  declare private folded: ReadonlyArray<string>;
  declare private layout: View;
  declare private coordinators: ReadonlyArray<Coordinator>;
  private readonly homeCoordinator = new ContextConsumer(this, {
    context: homeContext,
    subscribe: true,
  });
  declare private claims: ReadonlyArray<BranchClaim>;
  /** What is running for the picked work: its sessions, runs and checks, and why. */
  declare private workers: ReadonlyArray<LiveItem>;
  declare private drafts: ReadonlyMap<WorkId, Draft>;
  declare private errors: ReadonlyMap<WorkId, string>;
  declare private busy: ReadonlySet<WorkId>;
  declare private creating: Creating | undefined;
  /** Whether the filters a narrow list folds away are showing. */
  declare private filtersOpen: boolean;
  declare private linking: ReadonlyMap<
    WorkId,
    { readonly kind: LinkKind; readonly text: string }
  >;

  private goals: ReadonlyArray<Goal> = [];
  private createError: string | undefined;
  private seenTarget: unknown;
  private revealed: WorkId | undefined;
  private feeding:
    { readonly work: WorkId; readonly fiber: Following } | undefined;

  private readonly md = new MasterDetail<WorkId>(this, {
    sheet: "work",
    param: "work",
    widthKey,
    decode: (raw) => Option.getOrUndefined(decodeWork(raw)),
  });

  /** The tree under the filters, the chips' counts and the rows the keys reach, only when the tree, the filters or the folds change. */
  private readonly view = memoised(
    (tree: Tree, filters: Filter, folded: ReadonlyArray<string>) => {
      const everyone = everyWork(tree);
      const rows = shown(tree, filters);
      const columns = columnsOf(everyWork(rows), filters);

      const groups = [
        ...rows.projects.map((node) => ({
          id: String(node.project.id),
          title: node.project.title,
          goals: node.goals.map((item) => ({
            id: String(item.goal.id),
            title: item.goal.title,
            work: item.work,
          })),
        })),
        ...(rows.loose.length === 0
          ? []
          : [
              {
                id: looseId,
                title: "No goal",
                goals: [{ id: looseId, title: "", work: rows.loose }],
              },
            ]),
      ].map((group) => ({
        ...group,
        count: group.goals.reduce((sum, goal) => sum + goal.work.length, 0),
      }));

      return {
        groups,
        total: everyone.length,
        shown: everyWork(rows).length,
        counts: countsOf(everyone, filters),
        repos: [...new Set(everyone.flatMap((work) => work.repos))].toSorted(),
        stops: groups
          .filter((group) => !folded.includes(group.id))
          .flatMap((group) =>
            group.goals.flatMap((goal) =>
              goal.work.map((work) => String(work.id)),
            ),
          ),
        columns,
        board: columns.map((column) =>
          column.work.map((work) => String(work.id)),
        ),
      };
    },
  );

  constructor() {
    super();
    new Clock(this);
    this.tree = buildTree([], [], []);
    this.loaded = false;
    this.problem = undefined;
    this.filters = storedFilters();
    this.folded = storedFolded();
    this.layout = storedView();
    this.coordinators = [];
    this.claims = [];
    this.workers = [];
    this.drafts = new Map();
    this.errors = new Map();
    this.busy = new Set();
    this.creating = undefined;
    this.linking = new Map();
    this.filtersOpen = false;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    stop(this.feeding?.fiber);
    this.feeding = undefined;
  }

  protected override opened(remote: Remote) {
    stop(this.feeding?.fiber);
    this.feeding = undefined;
    this.calls.run(remote, this.follow());
    this.calls.run(remote, this.loadCoordinators());
  }

  /** The tree once, then every change to its work; a dropped stream reconnects and loads again. */
  private follow() {
    return Effect.gen({ self: this }, function* () {
      const work = yield* WorkService.Service;
      const early: Array<Work> = [];
      let listed = false;

      const following = yield* work.changes().pipe(
        Stream.runForEach((item) =>
          Effect.sync(() => (listed ? this.take(item) : early.push(item))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );

      const [projects, goals, list, claims] = yield* Effect.all(
        [work.projects(), work.goals({}), work.list({}), work.claims({})],
        { concurrency: "unbounded" },
      );

      this.goals = goals;
      this.claims = claims;
      this.tree = buildTree(projects, goals, list);
      this.loaded = true;
      this.problem = undefined;

      for (const item of early) this.take(item);

      listed = true;

      yield* Fiber.join(following);
    }).pipe(
      Effect.scoped,
      Effect.tapCause((cause) =>
        Effect.sync(() => {
          this.problem = Option.isSome(unauthorized(cause))
            ? "The server refused this page's token. Pair it again."
            : "The server isn't answering. Trying again.";
        }),
      ),
      Effect.sandbox,
      Effect.retry({
        schedule: Schedule.spaced("5 seconds"),
        while: (cause) => Option.isNone(unauthorized(cause)),
      }),
      Effect.repeat(Schedule.spaced("1 second")),
      Effect.ignore,
    );
  }

  /** One change, placed in the tree; goals are read again only when it names one the tree doesn't hold, and claims when it touches work that is picked or holds them (reaching done frees them). */
  private take(item: Work) {
    const unknown = needsGoals(this.tree, item);

    this.tree = applyWork(this.tree, item);

    if (
      this.md.selected === item.id ||
      this.claims.some((claim) => claim.work === item.id)
    )
      this.refreshClaims();

    const remote = this.remote.value;

    if (unknown && remote !== undefined)
      this.calls.run(
        remote,
        Effect.gen({ self: this }, function* () {
          const work = yield* WorkService.Service;

          const projects = yield* work.projects();

          this.goals = yield* work.goals({});
          this.tree = buildTree(projects, this.goals, [
            ...this.tree.byId.values(),
          ]);
        }).pipe(Effect.ignore),
      );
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
      if (current()) this.workers = applyChange(this.workers, change);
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

  private nameOf(id: CoordinatorId) {
    return this.coordinators.find((found) => found.id === id)?.name ?? id;
  }

  private filter(patch: Partial<Filter>) {
    this.filters = { ...this.filters, ...patch };
    storage.set(filtersKey, {
      ...(this.filters.coordinator !== undefined && {
        coordinator: this.filters.coordinator,
      }),
      states: this.filters.states,
      ...(this.filters.kind !== undefined && { kind: this.filters.kind }),
      ...(this.filters.repo !== undefined && { repo: this.filters.repo }),
    });
  }

  private toggled(state: State) {
    return this.filters.states.includes(state)
      ? this.filters.states.filter((each) => each !== state)
      : states.filter(
          (each) => each === state || this.filters.states.includes(each),
        );
  }

  private fold(id: string) {
    this.folded = this.folded.includes(id)
      ? this.folded.filter((each) => each !== id)
      : [...this.folded, id];
    storage.set(foldedKey, this.folded);
  }

  private show(layout: View) {
    this.layout = layout;
    storage.set(viewKey, layout);
  }

  /** The arrow keys on the board: along a column, home and end to its ends, and across to the next column. */
  private readonly onBoardKey = (event: KeyboardEvent) => {
    if (
      !isBoardKey(event.key) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;

    const from = MasterDetail.openOf(event);

    if (from === undefined) return;

    event.preventDefault();
    event.stopPropagation();

    const to = boardStep(
      this.view(this.tree, this.filters, this.folded).board,
      from,
      event.key,
    );

    if (to === undefined) return;

    this.md.cursor = to;
    this.md.focusOpen(to);
    this.requestUpdate();
  };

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
  ) {
    const remote = this.remote.value;

    if (remote === undefined || this.busy.has(work.id)) return;

    this.flag(work.id, true);
    this.fail(work.id, undefined);

    // A menu has closed, so with the work's detail not showing, the refusal goes in a toast
    const refuse = (message: string) => {
      this.fail(work.id, message);

      if (from === "menu" && this.md.selected !== work.id)
        toast(`${work.title}: ${message}`, { tone: "danger", key: "work" });
    };

    this.calls.run(
      remote,
      Effect.flatMap(WorkService.Service, run).pipe(
        Effect.match({
          onSuccess: (changed) => this.take(changed),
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

  private patch(work: Work, patch: WorkPatch, from: From = "button") {
    this.change(
      work,
      (service) => service.update({ work: work.id, patch }),
      from,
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
    if (state !== work.state) this.patch(work, { state }, from);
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

    const base = {
      kind: form.kind,
      title: form.title.trim(),
      stages: form.stages,
      coordinator,
    };

    this.calls.run(
      remote,
      Effect.flatMap(WorkService.Service, (service) =>
        service.create(
          form.goal === undefined ? base : { ...base, goal: form.goal },
        ),
      ).pipe(
        Effect.match({
          onSuccess: (created) => {
            this.take(created);
            this.creating = undefined;
            this.md.pick(created.id);
          },
          onFailure: (error) => {
            this.createError = Predicate.isTagged(error, "StageNotAllowed")
              ? `${error.stage} isn't allowed here: stages run research, spec, build, review, each once.`
              : "That goal no longer exists.";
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

  private readonly rowMenu = new RowMenu((row) => {
    const id = Option.getOrUndefined(decodeWork(row.getAttribute("data-work")));
    const work = id === undefined ? undefined : this.tree.byId.get(id);

    return work === undefined
      ? undefined
      : { name: work.title, actions: this.menuOf(work) };
  });

  /** A row's or card's menu: the detail's stage and state controls and its way to Activity, and the ID to copy. */
  private menuOf(work: Work): ReadonlyArray<RowAction> {
    // Another device may have moved the work while the menu was open
    const latest = () => this.tree.byId.get(work.id) ?? work;

    return [
      ...(this.busy.has(work.id)
        ? []
        : [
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

  private openActivity(work: Work) {
    this.open.value?.open({ area: "live", params: { work: work.id } });
  }

  private row(work: Work, now: number, tabbable: boolean) {
    const id = String(work.id);
    const picked = this.md.selected === work.id;
    const coordinator = this.nameOf(work.coordinator);

    return html`<li
      class="item"
      data-row=${id}
      data-work=${id}
      data-kind=${work.kind}
      data-state=${work.state}
      data-stage=${work.stage ?? ""}
      data-coordinator=${work.coordinator}
      data-title=${work.title}
      ?data-stale=${work.stale}
      aria-current=${picked ? "true" : nothing}
      @click=${() => this.md.pick(work.id)}
    >
      <button
        type="button"
        class="open"
        data-open=${id}
        tabindex=${tabbable ? 0 : -1}
      >
        <span class="title">${work.title}</span>
      </button>
      <span class="kind"><gw-chip size="xs">${work.kind}</gw-chip></span>
      <span class="quiet stage">${work.stage ?? "no stage"}</span>
      <span class="state"
        ><gw-chip size="xs" tone=${stateTone[work.state]} data-state-chip
          >${stateLabel[work.state]}</gw-chip
        ></span
      >
      <span class="quiet coordinator">${coordinator}</span>
      <span
        class="quiet age"
        title=${`Created ${DateTime.toDate(work.createdAt).toLocaleString()}, changed ${DateTime.toDate(work.updatedAt).toLocaleString()}`}
        >${ago(work, now)}</span
      >
      <span class="meta quiet"
        >${[work.kind, work.stage ?? "no stage", coordinator, ago(work, now)].join(" · ")}</span
      >
      ${moreButton}
    </li>`;
  }

  private group(
    group: ReturnType<typeof this.view>["groups"][number],
    now: number,
    tabbable: string | undefined,
  ) {
    const open = !this.folded.includes(group.id);

    return html`<section
      class="group"
      data-group=${group.id}
      data-key=${group.id}
    >
      <button
        type="button"
        class="heading"
        data-fold=${group.id}
        aria-expanded=${open}
        @click=${() => this.fold(group.id)}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d=${open ? phCaretDown : phCaretRight}></path>
        </svg>
        <span>${group.title}</span>
        <gw-chip size="xs">${group.count}</gw-chip>
      </button>
      ${
        open
          ? group.goals.map(
              (goal) =>
                html`<div data-goal=${goal.id}>
                  ${
                    goal.title === ""
                      ? nothing
                      : html`<h4 class="subheading">${goal.title}</h4>`
                  }
                  <ul>
                    ${repeat(
                      goal.work,
                      (work) => work.id,
                      (work) =>
                        this.row(work, now, String(work.id) === tabbable),
                    )}
                  </ul>
                </div>`,
            )
          : nothing
      }
    </section>`;
  }

  private card(work: Work, now: number, tabbable: boolean) {
    const id = String(work.id);

    return html`<li
      class="card"
      data-work=${id}
      data-kind=${work.kind}
      data-state=${work.state}
      data-stage=${work.stage ?? ""}
      data-coordinator=${work.coordinator}
      data-title=${work.title}
      ?data-stale=${work.stale}
      aria-current=${this.md.selected === work.id ? "true" : nothing}
      @click=${() => this.md.pick(work.id)}
    >
      <button
        type="button"
        class="open"
        data-open=${id}
        tabindex=${tabbable ? 0 : -1}
      >
        <span class="title">${work.title}</span>
      </button>
      ${moreButton}
      <span class="meta">
        <gw-chip size="xs">${work.kind}</gw-chip>
        <span class="quiet"
          >${[work.stage ?? "no stage", this.nameOf(work.coordinator), ago(work, now)].join(" · ")}</span
        >
      </span>
    </li>`;
  }

  private board(
    columns: ReturnType<typeof this.view>["columns"],
    now: number,
    tabbable: string | undefined,
  ) {
    return html`<div class="board" data-board @keydown=${this.onBoardKey}>
      ${columns.map(
        (column) =>
          html`<section class="column" data-column=${column.state}>
            <h3 class="column-heading">
              <span>${stateLabel[column.state]}</span>
              <gw-chip size="xs" data-column-count
                >${column.work.length}</gw-chip
              >
            </h3>
            ${
              column.work.length === 0
                ? html`<p class="quiet nothing" data-nothing>Nothing here</p>`
                : html`<ul>
                    ${repeat(
                      column.work,
                      (work) => work.id,
                      (work) =>
                        this.card(work, now, String(work.id) === tabbable),
                    )}
                  </ul>`
            }
          </section>`,
      )}
    </div>`;
  }

  private bar(view: ReturnType<typeof this.view>) {
    const { filters } = this;
    const { counts } = view;
    const set = filtersSet(filters);

    return html`<div
      class="bar"
      role="group"
      aria-label="Work filters"
      data-bar
      ?data-filters-open=${this.filtersOpen}
    >
      <gw-segmented
        size="small"
        label="Show work as"
        data-view
        .value=${this.layout}
        .options=${viewOptions}
        @change=${(event: Event) =>
          this.show(valueOf(event) === "board" ? "board" : "list")}
      ></gw-segmented>
      <gw-input
        type="search"
        size="small"
        label="Search"
        label-hidden
        placeholder="Search title or id"
        data-filter="query"
        .value=${filters.query}
        @input=${(event: Event) => this.filter({ query: valueOf(event) })}
      ></gw-input>
      <gw-select
        class="secondary"
        size="small"
        label="Coordinator"
        label-hidden
        data-filter="coordinator"
        .value=${filters.coordinator ?? everything}
        .options=${options([
          { value: everything, label: "Every coordinator" },
          ...inOrder(this.coordinators, this.homeCoordinator.value).map(
            (found) => ({
              value: found.id,
              label: `${found.name} (${counts.coordinators[found.id] ?? 0})`,
            }),
          ),
        ])}
        @change=${(event: Event) =>
          this.filter({
            coordinator: this.coordinators.find(
              (found) => found.id === valueOf(event),
            )?.id,
          })}
      ></gw-select>
      <gw-select
        class="secondary"
        size="small"
        label="Kind"
        label-hidden
        data-filter="kind"
        .value=${filters.kind ?? everything}
        .options=${options([
          { value: everything, label: "Any kind" },
          ...kinds.map((kind) => ({
            value: kind,
            label: `${kind} (${counts.kinds[kind]})`,
          })),
        ])}
        @change=${(event: Event) =>
          this.filter({
            kind: kinds.find((found) => found === valueOf(event)),
          })}
      ></gw-select>
      <gw-select
        class="secondary"
        size="small"
        label="Repo"
        label-hidden
        data-filter="repo"
        .value=${filters.repo ?? everything}
        .options=${options([
          { value: everything, label: "Any repo" },
          ...view.repos.map((repo) => ({ value: repo, label: repo })),
        ])}
        @change=${(event: Event) =>
          this.filter({
            repo: view.repos.find((found) => found === valueOf(event)),
          })}
      ></gw-select>
      <div class="chips secondary">
        ${states.map(
          (state) =>
            html`<gw-button
              size="small"
              appearance="outlined"
              variant="neutral"
              toggle
              data-filter-state=${state}
              ?pressed=${filters.states.includes(state)}
              @click=${() => this.filter({ states: this.toggled(state) })}
              >${stateLabel[state]} ${counts.states[state]}</gw-button
            >`,
        )}
      </div>
      <div class="tally">
        <gw-button
          class="fold"
          size="small"
          appearance="outlined"
          variant="neutral"
          toggle
          data-filters-toggle
          aria-expanded=${this.filtersOpen}
          ?pressed=${this.filtersOpen}
          @click=${() => {
            this.filtersOpen = !this.filtersOpen;
          }}
          >Filters${
            set === 0
              ? nothing
              : html` <gw-chip size="xs" data-filters-count>${set}</gw-chip>`
          }</gw-button
        >
        <div class="line">
          <gw-chip size="small" data-count
            >${view.shown} of ${view.total}</gw-chip
          >
          <gw-button
            size="small"
            data-new
            @click=${() => {
              this.createError = undefined;
              this.creating =
                this.creating === undefined ? emptyCreating : undefined;
            }}
            >New work</gw-button
          >
        </div>
      </div>
    </div>`;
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
          .options=${options(kinds.map((kind) => ({ value: kind, label: kind })))}
          @change=${(event: Event) => {
            const kind = kinds.find((found) => found === valueOf(event));

            if (kind !== undefined) set({ kind });
          }}
        ></gw-select>
        <gw-select
          size="small"
          label="Goal"
          data-field="new-goal"
          .value=${form.goal ?? everything}
          .options=${options([
            { value: everything, label: "No goal" },
            ...this.goals.map((goal) => ({
              value: goal.id,
              label: goal.title,
            })),
          ])}
          @change=${(event: Event) =>
            set({
              goal: this.goals.find((goal) => goal.id === valueOf(event))?.id,
            })}
        ></gw-select>
      </div>
      <div class="actions">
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
    return html`<section data-workers>
      <h3>Workers</h3>
      ${
        this.workers.length === 0
          ? html`<p class="quiet" data-empty="workers">
              Nothing is running on this work.
            </p>`
          : html`<ul>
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
                            @click=${() => {
                              const open = this.open.value;

                              open?.leaveThen(() => {
                                this.selected.value?.select(work.coordinator);
                                this.selected.value?.selectSession(
                                  item.session,
                                );
                                open.open("chat");
                              });
                            }}
                            >Open chat</gw-button
                          >`
                        : nothing
                    }
                    <span class="quiet grow">${item.why}</span>
                  </li>`,
              )}
            </ul>`
      }
    </section>`;
  }

  private detail(work: Work, now: number) {
    const draft = this.draftOf(work);
    const busy = this.busy.has(work.id);
    const error = this.errors.get(work.id);

    const form = this.linking.get(work.id) ?? {
      kind: "issue" as const,
      text: "",
    };

    const held = this.claims.filter((claim) => claim.work === work.id);
    const dirty = draft.title !== work.title || draft.body !== work.body;

    return html`<div
      class="details"
      data-detail=${work.id}
      data-row=${`detail:${work.id}`}
    >
      <div class="page-title">
        ${this.md.backButton("Back to the work")}
        <h2>${work.title}</h2>
        <gw-chip size="small">${work.kind}</gw-chip>
        <gw-chip size="small" tone=${stateTone[work.state]}
          >${stateLabel[work.state]}</gw-chip
        >
        ${
          work.stale
            ? html`<gw-chip size="small" tone="warning" data-stale-chip
                >Go back to it</gw-chip
              >`
            : nothing
        }
      </div>
      <p class="quiet ident" data-ident>
        ${this.nameOf(work.coordinator)} · ${work.id}
        ${work.repos.length === 0 ? "" : `· ${work.repos.join(", ")}`}
      </p>
      ${
        work.body === ""
          ? nothing
          : html`<p class="body" data-body>${work.body}</p>`
      }
      ${
        error === undefined
          ? nothing
          : html`<gw-alert tone="danger" data-error>${error}</gw-alert>`
      }
      <section>
        <h3>Stages</h3>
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
            .options=${options(allStages.map((stage) => ({ value: stage, label: stage })))}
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
            .options=${options(states.map((state) => ({ value: state, label: stateLabel[state] })))}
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
      </section>
      ${this.workersOf(work, now)}
      <section>
        <h3>Links</h3>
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
            .options=${options(linkKinds.map((found) => ({ value: found.id, label: found.label })))}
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
      </section>
      <section data-thread>
        <h3>Inbox thread</h3>
        ${
          work.thread === undefined
            ? html`<p class="quiet">No Inbox thread for this work.</p>`
            : html`<gw-copy
                label="Inbox thread"
                value=${work.thread}
                data-thread-id
              ></gw-copy>`
        }
      </section>
      ${
        held.length === 0
          ? nothing
          : html`<section>
              <h3>Branches</h3>
              <ul class="links" data-claims>
                ${held.map(
                  (claim) =>
                    html`<li data-claim>
                      Holds ${claim.repo}@${claim.branch} since
                      ${DateTime.formatIso(claim.since)}
                    </li>`,
                )}
              </ul>
            </section>`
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

  /** A jump here picks the piece, once the tree has it. */
  private jumped() {
    const target = this.open.value?.target;

    if (target === this.seenTarget) return;

    const asked = target?.area === "work" ? target.params : undefined;
    const wanted = asked?.work;

    if (wanted === undefined) {
      this.seenTarget = target;

      // Show all from the right column: this coordinator's open work
      if (asked?.coordinator !== undefined)
        this.filter({
          ...noFilter,
          coordinator: asked.coordinator,
          states: states.filter((state) => state !== "done"),
        });

      return;
    }

    if (!this.tree.byId.has(wanted)) return;

    this.seenTarget = target;
    this.md.pick(wanted);
    void this.updateComplete.then(() =>
      this.md.found(`[data-open="${CSS.escape(wanted)}"]`)?.scrollIntoView({
        block: "nearest",
      }),
    );
  }

  protected override updated(changed: PropertyValues) {
    super.updated(changed);
    this.jumped();

    // The board narrows to make room for the detail, which can leave the picked card off to the side
    if (this.layout === "board" && this.md.selected !== this.revealed) {
      const picked = this.md.selected;

      this.revealed = picked;

      if (picked !== undefined)
        this.md
          .found(`[data-open="${CSS.escape(picked)}"]`)
          ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }

    this.feed(this.md.selected);
    this.dataset["load"] = this.loaded ? "ready" : "loading";
    this.dataset["states"] = this.filters.states.join(",");
    this.dataset["coordinator"] = this.filters.coordinator ?? "";
    this.dataset["kind"] = this.filters.kind ?? "";
    this.dataset["repo"] = this.filters.repo ?? "";
    this.dataset["query"] = this.filters.query;
    this.dataset["view"] = this.layout;
  }

  override render() {
    const now = Date.now();
    const view = this.view(this.tree, this.filters, this.folded);
    const picked = this.md.selected;
    const work = picked === undefined ? undefined : this.tree.byId.get(picked);

    this.md.stops = this.layout === "board" ? view.board.flat() : view.stops;
    this.md.listAlone = this.layout === "board";
    this.md.listFallbackRem = this.layout === "board" ? 44 : undefined;

    const tabbable = this.md.tabbable();

    const list = html`${this.bar(view)}
      ${
        this.problem === undefined
          ? nothing
          : html`<gw-alert tone="warning" data-problem
              >${this.problem}</gw-alert
            >`
      }
      ${this.newWork()}
      <div class="scroll" ?data-board=${this.layout === "board"}>
        ${
          view.shown === 0
            ? this.loaded
              ? html`<gw-empty-state
                  class="empty"
                  data-empty
                  heading=${view.total === 0 ? "No work yet" : "No work matches"}
                  >${
                    view.total === 0
                      ? "Work the coordinators start shows here."
                      : html`<gw-button
                          size="small"
                          appearance="outlined"
                          variant="neutral"
                          data-action="clear-filters"
                          @click=${() => this.filter({ ...noFilter })}
                          >Clear the filters</gw-button
                        >`
                  }</gw-empty-state
                >`
              : html`<gw-skeleton-lines
                  lines="6"
                  data-empty
                  aria-busy="true"
                ></gw-skeleton-lines>`
            : html`<gw-context-menu
                targets="li.item, li.card"
                @open=${this.rowMenu.open}
                @select=${this.rowMenu.select}
              >
                ${
                  this.layout === "board"
                    ? this.board(view.columns, now, tabbable)
                    : view.groups.map((group) =>
                        this.group(group, now, tabbable),
                      )
                }
              </gw-context-menu>`
        }
      </div>`;

    const detail =
      picked === undefined
        ? html`<gw-empty-state
            class="empty"
            heading="Pick some work"
            data-empty="detail"
            >Its stages, workers and links show here.</gw-empty-state
          >`
        : work === undefined
          ? this.loaded
            ? html`<gw-empty-state
                class="empty"
                heading="That work isn't there"
                data-empty="missing"
                ><gw-button
                  size="small"
                  appearance="outlined"
                  variant="neutral"
                  @click=${() => this.md.back()}
                  >Back to the list</gw-button
                ></gw-empty-state
              >`
            : html`<gw-skeleton-lines
                lines="6"
                aria-busy="true"
              ></gw-skeleton-lines>`
          : this.detail(work, now);

    return this.md.render(list, detail);
  }
}

if (customElements.get("upkeep-work") === undefined)
  customElements.define("upkeep-work", WorkSheet);
