/**
 * The Automations sheet, `<upkeep-automations>`, a wide sheet (about
 * three quarters of the window up to a cap) still over the page: a list on the left and the one picked on the right, and on a
 * narrow screen the list alone, with the one picked as a page of its own.
 *
 * The list is one `gw-table` (`table.ts`): each automation's switch, name,
 * trigger in a few words, last run as an age with its outcome, next run and a
 * menu, grouped by coordinator, then a group for each machine holding its
 * `machine-<machine>-<stage>` automations, named by their job and folded at
 * the start. The table's own bar has the search, the coordinator, the states
 * (On, Off, Imported, Failing, Parked) and the trigger kinds, each with how
 * many it would show; what's picked is kept on this device, and while
 * anything filters every group with a match is open. The repositories parked
 * as a whole aren't in the table: a fold under it lists them, whatever the
 * filters say. A row's last
 * outcome comes from the run ends the Log holds, and from every run that ends
 * while the sheet is open (`runs.changes`). Pressing a row opens it, and the
 * arrow keys move between rows.
 *
 * The picked automation's side has its switch, a run by hand and Try it, its
 * triggers in words, `when`, coalescing, live state, source (imports land
 * switched off, in plain sight), open runs and its definition. The switch
 * calls `automations.setEnabled`. A run by hand calls `runs.queue`, which goes
 * through the gate like every other path, so an off automation is refused by
 * hand too and the sheet shows the gate's own answer (`Refused: off`,
 * `parked`, `own push`, or a deferral) rather than a guess of its own; one
 * whose steps need a repository, or a pull request, branch or range
 * (Bugbot), asks for them first. Try it calls `automations.tryIt` and, when
 * the run ends, reads its end row from the Log: every output held, the step
 * that decided and whether an agent started. The definition view loads the
 * wiki file, parses it in the page with the shared `parseDefinition` and
 * shows its issues inline; the server confirms with `automations.validate`,
 * and `automations.save` writes it back through the wiki and returns the
 * reloaded automation, which replaces its row, so a saved edit shows without
 * a reload. Whatever is refused keeps the edited text in the editor. Open
 * runs and parks come from `runs.list` and `runs.parks`; finished runs are
 * Log rows, so history opens the Log at the automation.
 *
 * The one picked is in the address (`automation`), as the Reports sheet's is.
 * On a narrow screen picking one adds a history entry, so Back, the chevron
 * and Escape return to the list with the focus on its row; on a wide one it
 * writes over the entry, so picking one after another adds none.
 */
import { ContextConsumer } from "@lit/context";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { parseDefinition } from "@upkeep/api/automations/definition";
import type { Automation, Issue } from "@upkeep/api/automations/Schema";
import * as Automations from "@upkeep/api/automations/Service";
import { AutomationId, RepoSlug, type RunId, WikiPath } from "@upkeep/api/ids";
import type { Entry, Page, Read } from "@upkeep/api/log/Schema";
import * as Log from "@upkeep/api/log/Service";
import { foldedText } from "@upkeep/api/runs/folded";
import {
  Fired,
  GateDecision,
  type Park,
  type Queued,
  type Run,
  RunChange,
} from "@upkeep/api/runs/Schema";
import * as Runs from "@upkeep/api/runs/Service";
import { bindable } from "@upkeep/api/steps";
import * as Wiki from "@upkeep/api/wiki/Service";
import { sheetQuery } from "@timmo001/groundwork-ui/adaptive.ts";
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-facts.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { pushRow } from "../shell/entry.ts";
import "@timmo001/groundwork-ui/define/gw-split-layout.ts";
import { GwSplitLayout } from "@timmo001/groundwork-ui/gw-split-layout.ts";
import {
  carryWidth,
  Leaving,
  pagedQuery,
  splitLayoutStyles,
} from "../shell/split-pages.ts";
import {
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Option,
  Predicate,
  Result,
  Schema,
  Stream,
} from "effect";
import { css, html, LitElement, nothing } from "lit";
import { live } from "lit/directives/live.js";
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import type { GwTable, TableRow } from "@timmo001/groundwork-ui/gw-table.ts";
import { createRef, ref } from "lit/directives/ref.js";
import { phCaretLeft } from "../icons.ts";
import {
  Clock,
  follow,
  type Following,
  memoised,
  since,
  type Services,
  stop,
} from "../live/support.ts";
import { checkedOf, sheetStyles, valueOf } from "../search/sheet.ts";
import { openContext, remoteContext } from "../shell/contexts.ts";
import { movingContext } from "../shell/moves.ts";
import type { RowAction } from "../row-menu.ts";
import { machineLabel, namesOf, type Names } from "../sessions/moves.ts";
import type { Machine } from "@upkeep/api/machines/Schema";
import type { Remote } from "../shell/remote.ts";
import {
  filtering,
  type Filters,
  filtersFrom,
  flipped,
  type Item,
  itemOf,
  kinds,
  lastOf,
  type Last,
  machineOf,
  noFilters,
  type Order,
  ordered,
  outcomeOf,
  type RowEntry,
  rowsOf,
  states,
} from "./list.ts";
import { ago, TableRows } from "../shell/table.ts";
import { columnsOf, failingIn, filtersOf, outcomeChip } from "./table.ts";
import { inOrder, type Home } from "../shell/order.ts";
import { homeContext } from "../shell/home.ts";
import { withMark } from "../shell/mark-element.ts";
import type { MarkData } from "@timmo001/groundwork-ui/mark.ts";
import { type Marks, markFor, marksContext } from "../shell/marks.ts";
import { coalesceWords, triggerWords, whenWords } from "./schedule.ts";
import { targetBindings } from "./target.ts";
import {
  decidingStep,
  decisionWords,
  type Ended,
  endedOf,
  outputWords,
} from "./trial.ts";

/** The coordinators' names by id, keyed in the page's order. */
const namesOfCoordinators = (
  coordinators: ReadonlyArray<Coordinator>,
  home: Home,
) =>
  Object.fromEntries(
    inOrder(coordinators, home).map((found) => [found.id, found.name]),
  );

type Load = "loading" | "ready" | "unreachable";

type Trial =
  | { readonly kind: "queued"; readonly decision: GateDecision }
  | {
      readonly kind: "ended";
      readonly decision: GateDecision;
      readonly ended: Ended;
    };

/** Where an action was asked for: a control that stays, or a row's menu, which has closed. */
type From = "button" | "menu";

interface RowState {
  readonly busy?: "switch" | "run" | "try" | undefined;
  readonly error?: string | undefined;
  readonly decision?: GateDecision | undefined;
  readonly trial?: Trial | undefined;
}

interface Form {
  readonly repo: string;
  readonly target: string;
}

type Failure =
  | { readonly kind: "invalid"; readonly issues: ReadonlyArray<Issue> }
  | { readonly kind: "failed"; readonly message: string };

interface Editor {
  readonly id: AutomationId;
  readonly path: WikiPath;
  readonly load: "loading" | "ready" | "missing" | "failed";
  readonly saved: string;
  readonly draft: string;
  readonly saving: boolean;
  readonly checked: "valid" | ReadonlyArray<Issue> | undefined;
  readonly failure: Failure | undefined;
}

const decodeRepo = Schema.decodeUnknownOption(RepoSlug);
const decodeAutomation = Schema.decodeUnknownOption(AutomationId);

const storage = getStorage();

const filtersKey = "upkeep.automations.filters";
const foldedKey = "upkeep.automations.folded";
const widthKey = "upkeep.automations.list.width";

/** What stays of the filters on this device: not the search, which starts empty. */
const Stored = Schema.Struct({
  owner: Schema.optionalKey(Schema.String),
  states: Schema.optionalKey(Schema.Array(Schema.Literals(states))),
  kinds: Schema.optionalKey(Schema.Array(Schema.Literals(kinds))),
});

const storedFilters = (): Filters => {
  const found = Schema.decodeUnknownOption(Stored)(storage.get(filtersKey));

  return Option.isNone(found)
    ? noFilters
    : filtersFrom("", {
        coordinator: found.value.owner === undefined ? [] : [found.value.owner],
        state: found.value.states ?? [],
        "trigger-kind": found.value.kinds ?? [],
      });
};

const storedFolded = () =>
  Option.getOrElse(
    Schema.decodeUnknownOption(Schema.Array(Schema.String))(
      storage.get(foldedKey),
    ),
    () => [],
  );

/** What a detail page leaves on its history entry, so Back returns to the list. */
const fromList = "upkeepAutomationFromList";

const pushedByList = () =>
  Option.isSome(
    Schema.decodeUnknownOption(
      Schema.Struct({ [fromList]: Schema.Literal(true) }),
    )(history.state),
  );

const noMachines: ReadonlyArray<Machine> = [];

/** The fields the steps bind from a firing, which a by-hand run has to be given. */
const bound = (automation: Automation): ReadonlyArray<string> =>
  Object.entries(bindable)
    .filter(([tag]) =>
      automation.definition.steps.some((step) => step._tag === tag),
    )
    .flatMap(([, fields]) => fields);

const upserted = <T>(
  items: ReadonlyArray<T>,
  item: T,
  key: (item: T) => string,
) => {
  const at = items.findIndex((found) => key(found) === key(item));

  return at === -1 ? [...items, item] : items.with(at, item);
};

export class AutomationsSheet extends LitElement {
  static override readonly properties = {
    automations: { state: true },
    runsOf: { state: true },
    parks: { state: true },
    names: { state: true },
    load: { state: true },
    last: { state: true },
    filters: { state: true },
    folded: { state: true },
    peeked: { state: true },
    selected: { state: true },
    narrow: { state: true },
    rows: { state: true },
    forms: { state: true },
    editor: { state: true },
  };

  static override readonly styles = [
    sheetStyles,
    css`
      :host {
        display: flex;
        flex: 1 1 auto;
        flex-direction: column;
        gap: var(--gw-space-3);
        min-height: 0;
        padding: 0;
      }

      /* A bottom sheet has no height of its own to fill: the lists scroll in what it allows */
      :host([data-bottom]) {
        flex: none;
        block-size: var(
          --gw-sheet-body-height,
          calc(min(var(--gw-sheet-height, 85vh), 100dvh) - 3.5rem)
        );
      }

      ${splitLayoutStyles}

      /* The table takes the pane's height, so its rows scroll under its bar and headings */
      .list {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
        box-sizing: border-box;
        block-size: 100%;
        min-height: 0;
        padding: var(--gw-space-2);
        /* What the parked repositories' list is a share of */
        container-type: size;
      }

      gw-table {
        flex: 1;
        min-height: 0;
      }

      /* Under the table, which gives it its height: one line until it's opened */
      .parks {
        flex: none;
      }

      /* Left out of a pane too short for it and two whole rows: a narrow one needs more, its rows being folded */
      @container (height < 25rem) or ((width < 34rem) and (height < 28rem)) {
        .parks {
          display: none;
        }
      }

      .parks ul {
        display: grid;
        gap: var(--gw-space-2);
        max-block-size: 25cqb;
        margin: 0;
        padding: 0;
        overflow-y: auto;
        list-style: none;
      }

      .parks li {
        display: flex;
        flex-wrap: wrap;
        gap: 0 var(--gw-space-3);
        justify-content: space-between;
        overflow-wrap: anywhere;
      }

      .parks li span + span {
        color: var(--gw-color-text-secondary);
      }

      .back {
        flex: none;
      }

      .page-title {
        display: flex;
        gap: var(--gw-space-2);
        align-items: center;
        padding-block: var(--gw-space-2);
      }

      .page-title h2 {
        flex: 1;
        min-width: 0;
        margin: 0;
        font-size: var(--gw-font-size-l);
        color: var(--gw-color-text-strong);
        overflow-wrap: anywhere;
      }

      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
      }

      .sections {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr));
        gap: var(--gw-space-4);
        align-items: start;
        padding-block-start: var(--gw-space-3);
      }

      .sections > section {
        display: grid;
        gap: var(--gw-space-2);
        min-width: 0;
      }

      .sections > .wide {
        grid-column: 1 / -1;
      }

      .editor {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-3);
      }

      h3 {
        font-size: var(--gw-font-size-m);
      }

      .details {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-3);
      }

      .details ul {
        display: grid;
        gap: var(--gw-space-1);
      }

      .empty {
        padding: var(--gw-space-8) var(--gw-space-4);
      }
    `,
  ];

  declare private automations: ReadonlyArray<Automation>;
  declare private runsOf: Readonly<Record<string, ReadonlyArray<Run>>>;
  declare private parks: ReadonlyArray<Park>;
  declare private names: Readonly<Record<string, string>>;
  private listed: ReadonlyArray<Coordinator> = [];
  private readonly marks = new ContextConsumer(this, {
    context: marksContext,
    subscribe: true,
  });
  private readonly homeCoordinator = new ContextConsumer(this, {
    context: homeContext,
    subscribe: true,
    callback: (home) => {
      if (this.listed.length > 0)
        this.names = namesOfCoordinators(this.listed, home);
    },
  });
  declare private load: Load;
  /** What each automation's latest run came to, from the Log and from runs that end while it's open. */
  declare private last: Readonly<Record<string, Last>>;
  declare private filters: Filters;
  /** The groups someone folded, or opened where they start folded. */
  declare private folded: ReadonlyArray<string>;
  /** The groups folded since the last change of the filters, while anything filters. */
  declare private peeked: ReadonlyArray<string>;
  /** The automation whose side is shown, which is the address's `automation`. */
  declare private selected: AutomationId | undefined;
  declare private narrow: boolean;
  declare private rows: Readonly<Record<string, RowState>>;
  declare private forms: Readonly<Record<string, Form>>;
  declare private editor: Editor | undefined;

  private following: Following | undefined;
  private generation = 0;
  private followed: Remote | undefined;
  private readonly fibers = new Set<Fiber.Fiber<void>>();
  private readonly trials = new Map<string, Fiber.Fiber<void>>();
  private seenTarget: unknown;

  private readonly table = createRef<GwTable>();
  private readonly tableRowsOf = new TableRows(this.table);

  /** What the table's cells and menus draw from, and its groups, as last drawn. */
  private entries: ReadonlyMap<string, RowEntry> = new Map();
  private groups: ReadonlyArray<string> = [];

  /** The row to put the focus back on once its detail closes, and the list's scroll to restore. */
  private returnTo: string | undefined;
  private focusBack = false;
  /** The automation whose editor a row's menu asked for, to bring into view once it's drawn. */
  private reveal: AutomationId | undefined;

  private readonly leaving = new Leaving(this);
  private readonly screen = window.matchMedia(pagedQuery);
  private readonly bottom = window.matchMedia(sheetQuery());

  private readonly remote = new ContextConsumer(this, {
    context: remoteContext,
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
  private readonly machineNames = memoised(namesOf);

  /** What a machine is called: its name when it has one, else its id. */
  private machineName(machine: string) {
    return (
      this.machineNames(this.moving.value?.machines ?? noMachines).get(
        machine,
      ) ?? machine
    );
  }

  /** The automations as items, and how their owners are named and ordered, only when something they read changes. */
  private readonly view = memoised(
    (
      automations: ReadonlyArray<Automation>,
      last: Readonly<Record<string, Last>>,
      parks: ReadonlyArray<Park>,
      names: Readonly<Record<string, string>>,
      machines: ReadonlyArray<Machine>,
    ) => {
      const items = automations.map((automation) =>
        itemOf(automation, last[automation.definition.id], parks),
      );

      // `names` is keyed in the page's order; an owner that's no coordinator goes last
      const keys = Object.keys(names);

      const order: Order = {
        labelOf: (owner) =>
          owner === "by-repo" ? "By repository" : (names[owner] ?? owner),
        placeOf: (owner) => {
          const at = keys.indexOf(owner);

          return at === -1 ? keys.length : at;
        },
        machines: machines.map((machine) => machine.id),
      };

      return { items: ordered(items, order), order };
    },
  );

  private viewNow() {
    return this.view(
      this.automations,
      this.last,
      this.parks,
      this.names,
      this.moving.value?.machines ?? noMachines,
    );
  }

  /** The table's rows, again when an automation, what's under way or the time they say changes. */
  private readonly tableRows = memoised(
    (
      items: ReadonlyArray<Item>,
      busy: Readonly<Record<string, RowState>>,
      names: Names,
      _quarter: number,
    ) =>
      rowsOf(
        items,
        (id) => busy[id]?.busy,
        (machine) => machineLabel(names, machine),
      ),
  );

  private readonly groupsIn = memoised((rows: ReadonlyArray<TableRow>) => [
    ...new Set(rows.map((row) => String(row["group"]))),
  ]);

  private readonly filterSets = memoised(filtersOf);

  private readonly filterValues = memoised((filters: Filters) => ({
    coordinator: filters.owner === undefined ? [] : [filters.owner],
    state: filters.states,
    "trigger-kind": filters.kinds,
  }));

  private readonly foldedOf = memoised(flipped);

  /** The definition's issues as the page parses it, again only when the text or path changes. */
  private readonly issuesOf = memoised(
    (path: WikiPath, text: string): ReadonlyArray<Issue> => {
      const parsed = parseDefinition({ path, text });

      return Result.isFailure(parsed) ? parsed.failure : [];
    },
  );

  constructor() {
    super();
    new Clock(this);
    this.automations = [];
    this.runsOf = {};
    this.parks = [];
    this.names = {};
    this.load = "loading";
    this.last = {};
    this.filters = storedFilters();
    this.folded = storedFolded();
    this.selected = this.addressed();
    this.narrow = this.screen.matches;
    carryWidth(widthKey);
    this.peeked = [];
    this.rows = {};
    this.forms = {};
    this.editor = undefined;
    this.addEventListener("keydown", this.onListEscape);
  }

  /** The automation the address names. */
  private addressed() {
    return Option.getOrUndefined(
      decodeAutomation(new URL(location.href).searchParams.get("automation")),
    );
  }

  override connectedCallback() {
    super.connectedCallback();
    this.screen.addEventListener("change", this.onScreen);
    this.bottom.addEventListener("change", this.onScreen);
    window.addEventListener("keydown", this.onKey, true);
    this.onScreen();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.screen.removeEventListener("change", this.onScreen);
    this.bottom.removeEventListener("change", this.onScreen);
    window.removeEventListener("keydown", this.onKey, true);
    stop(this.following);
    this.following = undefined;
    this.followed = undefined;

    for (const fiber of [...this.fibers, ...this.trials.values()])
      void Effect.runFork(Fiber.interrupt(fiber));

    this.fibers.clear();
    this.trials.clear();

    // The address names the automation only while its sheet is open
    const url = new URL(location.href);

    if (url.searchParams.get("sheet") !== "automations") {
      url.searchParams.delete("automation");
      history.replaceState(history.state, "", url);
    }
  }

  private readonly onScreen = () => {
    this.narrow = this.screen.matches;
    this.toggleAttribute("data-bottom", this.bottom.matches);
  };

  private fork(effect: Effect.Effect<void, never, Services>) {
    const remote = this.remote.value;

    if (remote === undefined) return undefined;

    const fiber = remote.runFork(effect);

    this.fibers.add(fiber);
    fiber.addObserver(() => this.fibers.delete(fiber));

    return fiber;
  }

  private reopen() {
    const remote = this.remote.value;
    const target = this.open.value?.target;

    if (target !== this.seenTarget) {
      this.seenTarget = target;

      const wanted =
        target?.area === "automations"
          ? decodeAutomation(target.params.automation)
          : Option.none();

      if (Option.isSome(wanted)) this.pick(wanted.value);
    }

    // Back and Forward: the address says which is open, and the history entry already is
    const asked = this.addressed();

    if (asked !== this.selected) this.show(asked);

    if (remote === undefined) {
      stop(this.following);
      this.following = undefined;
      this.followed = undefined;
      this.load = "loading";

      return;
    }

    if (this.followed === remote) return;

    const generation = ++this.generation;
    const current = () => this.generation === generation;

    stop(this.following);
    this.followed = remote;
    this.load = "loading";

    const loaded = (
      automations: ReadonlyArray<Automation>,
      parks: ReadonlyArray<Park>,
      coordinators: ReadonlyArray<Coordinator>,
      page: Page,
    ) => {
      if (!current()) return;

      this.automations = automations;
      this.parks = parks;
      this.listed = coordinators;
      this.names = namesOfCoordinators(
        coordinators,
        this.homeCoordinator.value,
      );
      this.last = { ...lastOf(page.entries), ...this.last };
      this.load = "ready";
    };

    const changed = (change: RunChange) => {
      if (current()) this.runChanged(change);
    };

    const listed = (id: AutomationId, open: ReadonlyArray<Run>) => {
      if (current()) this.runsOf = { ...this.runsOf, [id]: open };
    };

    const selected = () => this.selected;

    // The definitions and parks are read when the sheet opens and again after
    // a dropped link, which also reads the runs of the automation that is
    // open; the runs a details view lists follow `runs.changes`, and a
    // stream that ends or drops ends the body so it is followed again
    const body = Effect.gen(function* () {
      const runs = yield* Runs.Service;

      const following = yield* runs.changes().pipe(
        Stream.runForEach((change) => Effect.sync(() => changed(change))),
        Effect.forkScoped({ startImmediately: true }),
      );

      const [automations, parks, coordinators, page] = yield* Effect.all([
        Effect.flatMap(Automations.Service, (service) => service.list({})),
        runs.parks(),
        Effect.flatMap(Coordinators.Service, (service) => service.list()),
        // The run ends are what the last outcomes come from; a Log that doesn't answer leaves them out
        Effect.flatMap(Log.Service, (log) =>
          log.read({ kinds: ["run"], limit: 400 }),
        ).pipe(Effect.catchCause(() => Effect.succeed<Page>({ entries: [] }))),
      ]);

      loaded(automations, parks, coordinators, page);

      const open = selected();

      if (open !== undefined)
        listed(open, yield* runs.list({ automation: open }));

      yield* Fiber.join(following);
    });

    this.following = follow(remote, body, () => {
      if (current()) this.load = "unreachable";
    });
  }

  /** An open run changed or ended, for the automations whose runs are listed, and what an end came to. */
  private runChanged(change: RunChange) {
    RunChange.match(change, {
      Changed: (found) => {
        const id = found.run.automation;
        const own = this.runsOf[id];

        if (own !== undefined)
          this.runsOf = {
            ...this.runsOf,
            [id]: upserted(own, found.run, (each) => each.id),
          };
      },
      Ended: (found) => {
        const own = this.runsOf[found.automation];

        this.last = {
          ...this.last,
          [found.automation]: {
            outcome: outcomeOf(found.result),
            at: Date.now(),
          },
        };

        if (own?.some((each) => each.id === found.run))
          this.runsOf = {
            ...this.runsOf,
            [found.automation]: own.filter((each) => each.id !== found.run),
          };
      },
    });
  }

  private row(id: AutomationId, patch: RowState) {
    this.rows = { ...this.rows, [id]: { ...this.rows[id], ...patch } };
  }

  private replace(automation: Automation) {
    this.automations = upserted(
      this.automations,
      automation,
      (each) => each.definition.id,
    );
  }

  /** The element in the sheet that matches, for the keys and focus to reach it. */
  private found(selector: string) {
    const found = this.renderRoot.querySelector(selector);

    return found instanceof HTMLElement ? found : undefined;
  }

  /** What picking or leaving an automation shows: on a narrow screen the list and its detail swap as pages. */
  private show(id: AutomationId | undefined) {
    if (this.narrow) {
      if (id === undefined) this.returnTo = this.selected;

      // Coming from the list, the layout says when the page can take the focus
      this.focusBack = id !== undefined && this.selected !== undefined;
    }

    this.selected = id;

    if (id !== undefined) this.loadRuns(id);
  }

  private readonly onBack = (event: Event) => {
    if (event.target !== event.currentTarget) return;

    event.preventDefault();
    this.back();
  };

  /** The layout is about to move the focus: on the way back it goes to the row. */
  private readonly onBeforeFocus = (
    event: CustomEvent<{ readonly page: "list" | "detail" }>,
  ) => {
    const layout = event.currentTarget;

    if (!(layout instanceof GwSplitLayout) || event.target !== layout) return;

    if (event.detail.page === "detail") {
      // Beside the table the focus stays on the row
      if (!layout.paged) event.preventDefault();

      // After the layout has put the page in view, at its top
      queueMicrotask(() => this.revealEditor());

      return;
    }

    const id = this.returnTo;

    if (id === undefined) return;

    event.preventDefault();
    this.returnTo = undefined;
    void this.tableRowsOf.returnFocus(id, undefined);
  };

  private revealEditor() {
    if (this.reveal === undefined) return;

    const editor = this.found(
      `[data-editor="${CSS.escape(this.reveal)}"], [data-editor="missing"], [data-editor="failed"]`,
    );

    if (editor?.checkVisibility({ visibilityProperty: true }) !== true) return;

    editor.scrollIntoView({ block: "start" });
    this.reveal = undefined;
  }

  /** A row is picked: its detail shows, with an entry of its own to go back through on a narrow screen. */
  private pick(id: AutomationId) {
    if (id === this.selected) return;

    const url = new URL(location.href);

    url.searchParams.set("automation", id);

    if (this.narrow && this.selected === undefined)
      pushRow({ [fromList]: true }, url);
    else history.replaceState(history.state, "", url);

    this.show(id);
  }

  /** Back to the list: a step back through history when the list pushed the detail, else the list takes the entry's place. */
  private back() {
    if (this.selected === undefined) return;

    if (pushedByList()) {
      history.back();

      return;
    }

    const url = new URL(location.href);

    url.searchParams.delete("automation");
    history.replaceState(history.state, "", url);
    // Beside the table, the detail's Close hands the focus back to its row
    this.returnTo = this.selected;
    this.show(undefined);
  }

  /** Escape closes the detail page before it closes the sheet, whose own handler hears the key after this, wherever the focus is in it: unless a menu or list is open, which the key closes first. */
  private readonly onKey = (event: KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      !this.narrow ||
      this.selected === undefined ||
      event
        .composedPath()
        .some(
          (each) =>
            each instanceof Element &&
            each.getAttribute("aria-expanded") === "true",
        )
    )
      return;

    event.preventDefault();
    event.stopPropagation();
    this.back();
  };

  /** Beside the table the layout takes Escape in the detail only: from the list it lets go of the one picked too, before the sheet hears the key. */
  private readonly onListEscape = (event: KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      this.narrow ||
      this.selected === undefined
    )
      return;

    event.preventDefault();
    event.stopPropagation();
    this.back();
  };

  /** The automation's open runs, read when it's picked. */
  private loadRuns(id: AutomationId) {
    this.fork(
      Effect.flatMap(Runs.Service, (runs) =>
        runs.list({ automation: id }),
      ).pipe(
        Effect.map((open) => {
          this.runsOf = { ...this.runsOf, [id]: open };
        }),
        Effect.catchCause(() => Effect.void),
      ),
    );
  }

  private setEnabled(
    automation: Automation,
    enabled: boolean,
    from: From = "button",
  ) {
    const id = automation.definition.id;

    this.row(id, { busy: "switch", decision: undefined });
    this.fork(
      Effect.flatMap(Automations.Service, (service) =>
        service.setEnabled({ automation: id, enabled }),
      ).pipe(
        Effect.match({
          onSuccess: (updated) => this.replace(updated),
          onFailure: () =>
            this.refused(automation, "That automation isn't there.", from),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            this.refused(automation, "The server didn't answer.", from),
          ),
        ),
        Effect.ensuring(Effect.sync(() => this.clearBusy(id))),
      ),
    );
  }

  /** Shows why an action didn't happen: in the detail, and in a toast when a menu asked and its detail isn't showing. */
  private refused(automation: Automation, error: string, from: From) {
    this.row(automation.definition.id, { error });
    this.told(automation, error, "danger", from);
  }

  private told(
    automation: Automation,
    words: string,
    tone: "danger" | "info" | "warning",
    from: From,
  ) {
    if (from === "menu" && this.selected !== automation.definition.id)
      toast(`${automation.definition.title}: ${words}`, {
        tone,
        key: "automation",
      });
  }

  private clearBusy(id: AutomationId) {
    const { busy: _busy, ...rest } = this.rows[id] ?? {};

    this.rows = { ...this.rows, [id]: rest };
  }

  /** The run forms whose words a run has already been asked for with. */
  private readonly ran = new WeakSet<Form>();

  /** Whether closing now would lose an edited definition, or words typed for a run not yet asked for. */
  get holdsText() {
    return (
      (this.editor !== undefined && this.editor.draft !== this.editor.saved) ||
      Object.values(this.forms).some(
        (form) =>
          !this.ran.has(form) &&
          (form.repo.trim() !== "" || form.target.trim() !== ""),
      )
    );
  }

  private form(id: AutomationId): Form {
    return this.forms[id] ?? { repo: "", target: "" };
  }

  private edit(id: AutomationId, patch: Partial<Form>) {
    this.forms = { ...this.forms, [id]: { ...this.form(id), ...patch } };
  }

  private queued(id: AutomationId, queued: Queued, tried: boolean) {
    const run = queued.run;

    if (run !== undefined)
      this.runsOf = {
        ...this.runsOf,
        [id]: upserted(this.runsOf[id] ?? [], run, (each) => each.id),
      };

    if (!tried) {
      this.row(id, { decision: queued.decision });

      return;
    }

    this.row(id, {
      decision: queued.decision,
      trial: { kind: "queued", decision: queued.decision },
    });

    if (run === undefined) return;

    const previous = this.trials.get(id);

    if (previous !== undefined) void Effect.runFork(Fiber.interrupt(previous));

    const watching = this.fork(this.watchTrial(id, queued.decision, run.id));

    if (watching !== undefined) {
      this.trials.set(id, watching);
      watching.addObserver(() => {
        if (this.trials.get(id) === watching) this.trials.delete(id);
      });
    }
  }

  /**
   * Waits for the trial run's end row in the Log and shows what it came to,
   * then lets the Log stream go: it stops as soon as the end is shown.
   */
  private watchTrial(id: AutomationId, decision: GateDecision, run: RunId) {
    const ended = (entry: Entry) => {
      const result = endedOf(entry);

      if (result === undefined) return false;

      this.row(id, { trial: { kind: "ended", decision, ended: result } });

      return true;
    };

    const read: Read = { run, limit: 20 };

    return Effect.scoped(
      Effect.gen(function* () {
        const log = yield* Log.Service;
        const settled = yield* Deferred.make<void>();

        // Subscribe before reading, so an end that lands between the two isn't missed
        yield* log.tail(read).pipe(
          Stream.runForEach((entry) =>
            Effect.sync(() => ended(entry)).pipe(
              Effect.flatMap((done) =>
                done ? Deferred.succeed(settled, undefined) : Effect.void,
              ),
            ),
          ),
          Effect.ensuring(Deferred.succeed(settled, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );

        const found = (yield* log.read(read)).entries.some(ended);

        if (found) yield* Deferred.succeed(settled, undefined);

        yield* Deferred.await(settled);
      }),
    ).pipe(Effect.catchCause(() => Effect.void));
  }

  private runByHand(automation: Automation, from: From = "button") {
    const id = automation.definition.id;
    const form = this.form(id);

    const repo =
      form.repo.trim() === "" ? undefined : decodeRepo(form.repo.trim());

    if (repo !== undefined && Option.isNone(repo)) {
      this.refused(
        automation,
        "That isn't a repository: write it as owner/repo.",
        from,
      );

      return;
    }

    const bindings = targetBindings(form.target);

    this.row(id, { busy: "run", error: undefined });
    this.fork(
      Effect.flatMap(Runs.Service, (runs) =>
        runs.queue({
          automation: id,
          fired: Fired.cases.ByHand.make({
            by: "dashboard",
            ...(repo !== undefined && { repo: repo.value }),
            ...(bindings !== undefined && { bindings }),
          }),
        }),
      ).pipe(
        Effect.match({
          onSuccess: (queued) => {
            if (!GateDecision.guards.Refused(queued.decision))
              this.ran.add(form);

            this.queued(id, queued, false);
            this.told(
              automation,
              decisionWords(queued.decision),
              GateDecision.guards.Refused(queued.decision) ? "warning" : "info",
              from,
            );
          },
          onFailure: () =>
            this.refused(automation, "That automation isn't there.", from),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            this.refused(automation, "The server didn't answer.", from),
          ),
        ),
        Effect.ensuring(Effect.sync(() => this.clearBusy(id))),
      ),
    );
  }

  private tryIt(automation: Automation) {
    const id = automation.definition.id;
    const form = this.form(id);
    const text = form.repo.trim();
    const repo = text === "" ? undefined : decodeRepo(text);

    if (repo !== undefined && Option.isNone(repo)) {
      this.row(id, {
        error: "That isn't a repository: write it as owner/repo.",
      });

      return;
    }

    this.row(id, { busy: "try", error: undefined });
    this.fork(
      Effect.flatMap(Automations.Service, (service) =>
        service.tryIt({
          automation: id,
          ...(repo !== undefined && { repo: repo.value }),
        }),
      ).pipe(
        Effect.match({
          onSuccess: (queued) => {
            this.ran.add(form);
            this.queued(id, queued, true);
          },
          onFailure: () =>
            this.row(id, { error: "That automation isn't there." }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            this.row(id, { error: "The server didn't answer." }),
          ),
        ),
        Effect.ensuring(Effect.sync(() => this.clearBusy(id))),
      ),
    );
  }

  private openEditor(automation: Automation) {
    const id = automation.definition.id;
    const path = automation.path;

    this.editor = {
      id,
      path,
      load: "loading",
      saved: "",
      draft: "",
      saving: false,
      checked: undefined,
      failure: undefined,
    };

    const show = (patch: Partial<Editor>) => {
      if (this.editor?.id === id) this.editor = { ...this.editor, ...patch };
    };

    this.fork(
      Effect.flatMap(Wiki.Service, (wiki) =>
        wiki.page({ path: WikiPath.make(path.replace(/\.md$/, "")) }),
      ).pipe(
        Effect.match({
          onSuccess: (page) =>
            show({ load: "ready", saved: page.markdown, draft: page.markdown }),
          onFailure: () => show({ load: "missing" }),
        }),
        Effect.catchCause(() => Effect.sync(() => show({ load: "failed" }))),
      ),
    );
  }

  private validate(editor: Editor) {
    // The draft may be edited while the server checks the one it was sent
    const show = (patch: Partial<Editor>) => {
      if (this.editor?.id === editor.id && this.editor.draft === editor.draft)
        this.editor = { ...this.editor, ...patch };
    };

    this.fork(
      Effect.flatMap(Automations.Service, (service) =>
        service.validate({ path: editor.path, text: editor.draft }),
      ).pipe(
        Effect.match({
          onSuccess: () => show({ checked: "valid" }),
          onFailure: (error) => show({ checked: error.issues }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            show({
              failure: { kind: "failed", message: "The server didn't answer." },
            }),
          ),
        ),
      ),
    );
  }

  private save(editor: Editor) {
    if (editor.saving) return;

    const show = (patch: Partial<Editor>) => {
      if (this.editor?.id === editor.id)
        this.editor = { ...this.editor, ...patch };
    };

    show({ saving: true, failure: undefined, checked: undefined });
    this.fork(
      Effect.flatMap(Automations.Service, (service) =>
        service.save({ path: editor.path, text: editor.draft }),
      ).pipe(
        Effect.match({
          onSuccess: (saved) => {
            this.replace(saved);
            show({ saving: false, saved: editor.draft, failure: undefined });
          },
          onFailure: (error) =>
            show({
              saving: false,
              failure: Predicate.isTagged(error, "InvalidDefinition")
                ? { kind: "invalid", issues: error.issues }
                : { kind: "failed", message: error.message },
            }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            show({
              saving: false,
              failure: { kind: "failed", message: "The server didn't answer." },
            }),
          ),
        ),
      ),
    );
  }

  private trialView(automation: Automation, trial: Trial) {
    const id = automation.definition.id;

    if (trial.kind === "queued")
      return html`<gw-alert
        tone="info"
        data-row=${`trial:${id}`}
        data-state="queued"
        data-decision=${trial.decision._tag}
      >
        <strong>Try it: ${decisionWords(trial.decision)}.</strong>
        ${
          GateDecision.guards.Refused(trial.decision)
            ? nothing
            : html`<span class="muted">
                Waiting for a worker. Every output will be held.
              </span>`
        }
      </gw-alert>`;

    const { ended } = trial;
    const decided = decidingStep(ended);
    const step = automation.definition.steps[decided];

    return html`<gw-alert
      tone="info"
      data-row=${`trial:${id}`}
      data-state="ended"
      data-result=${ended.result}
      data-agent=${ended.agent}
      data-held=${ended.outputs.length}
      data-decided=${step?._tag ?? ""}
    >
      <strong>Try it: ${ended.result}.</strong>
      ${ended.agent ? "An agent started." : "no agent"}
      ${
        step === undefined
          ? nothing
          : html`<p>
              Step ${decided + 1} of ${automation.definition.steps.length},
              ${step._tag}, decided.
            </p>`
      }
      ${
        ended.outputs.length === 0
          ? html`<p class="muted" data-outputs="none">Nothing was held.</p>`
          : html`<p>Every output was held, none was made:</p>
              <ul data-outputs>
                ${ended.outputs.map((output) => html`<li>${outputWords(output)}</li>`)}
              </ul>`
      }
    </gw-alert>`;
  }

  private editorView(automation: Automation) {
    const editor = this.editor;

    if (editor?.id !== automation.definition.id)
      return html`<gw-button
        appearance="outlined"
        variant="neutral"
        size="small"
        data-action="edit"
        @click=${() => this.openEditor(automation)}
        >Edit the definition</gw-button
      >`;

    if (editor.load === "loading")
      return html`<gw-skeleton-lines
        lines="6"
        aria-busy="true"
      ></gw-skeleton-lines>`;

    if (editor.load === "missing")
      return html`<gw-alert tone="warning" data-editor="missing">
        ${editor.path} isn't in the wiki yet.
      </gw-alert>`;

    if (editor.load === "failed")
      return html`<gw-alert tone="danger" data-editor="failed">
        The server didn't answer for ${editor.path}.
      </gw-alert>`;

    const issues = this.issuesOf(editor.path, editor.draft);
    const dirty = editor.draft !== editor.saved;

    return html`<div
      class="editor"
      data-row=${`editor:${editor.id}`}
      data-editor=${editor.id}
      data-dirty=${dirty}
    >
      <header class="actions">
        <h3 class="grow">${editor.path}</h3>
        <gw-button
          appearance="outlined"
          variant="neutral"
          size="small"
          @click=${() => (this.editor = undefined)}
          >Close</gw-button
        >
      </header>
      <gw-input
        multiline
        monospace
        rows="14"
        label="Definition"
        label-hidden
        data-input="definition"
        .value=${editor.draft}
        @input=${(event: Event) => {
          if (this.editor?.id === editor.id)
            this.editor = {
              ...this.editor,
              draft: valueOf(event),
              checked: undefined,
              failure: undefined,
            };
        }}
      ></gw-input>
      ${
        issues.length === 0
          ? html`<p
              class="muted"
              data-row=${`parse:${editor.id}`}
              data-issues="0"
            >
              This definition parses.
            </p>`
          : html`<ul data-issues=${issues.length}>
              ${issues.map(
                (issue) =>
                  html`<li
                    data-row=${`issue:${issue.path}`}
                    data-message=${issue.message}
                  >
                    ${issue.path === "" ? "" : `${issue.path}: `}${issue.message}
                  </li>`,
              )}
            </ul>`
      }
      <div class="actions">
        <gw-button
          appearance="outlined"
          size="small"
          data-action="validate"
          @click=${() => this.validate(editor)}
          >Check on the server</gw-button
        >
        <gw-button
          size="small"
          data-action="save"
          ?disabled=${!dirty}
          ?loading=${editor.saving}
          @click=${() => this.save(editor)}
          >Save</gw-button
        >
      </div>
      ${
        editor.checked === "valid"
          ? html`<gw-alert
              tone="success"
              data-row="checked"
              data-checked="valid"
            >
              The server accepts it.
            </gw-alert>`
          : editor.checked === undefined
            ? nothing
            : html`<gw-alert
                tone="danger"
                data-row="checked"
                data-checked="invalid"
              >
                <ul>
                  ${editor.checked.map(
                    (issue) =>
                      html`<li>
                        ${issue.path === "" ? "" : `${issue.path}: `}${issue.message}
                      </li>`,
                  )}
                </ul>
              </gw-alert>`
      }
      ${
        editor.failure === undefined
          ? nothing
          : editor.failure.kind === "invalid"
            ? html`<gw-alert
                tone="danger"
                data-row="failure"
                data-failure="invalid"
              >
                It wasn't saved. The server found
                ${editor.failure.issues.length === 1 ? "a problem" : "problems"}:
                ${editor.failure.issues.map(
                  (issue) =>
                    html`<div>
                      ${issue.path === "" ? "" : `${issue.path}: `}${issue.message}
                    </div>`,
                )}
              </gw-alert>`
            : html`<gw-alert
                tone="danger"
                data-row="failure"
                data-failure="failed"
              >
                It wasn't saved: ${editor.failure.message}
              </gw-alert>`
      }
    </div>`;
  }

  /** The picked automation's side: its switch, what runs it by hand, and everything about it. */
  private detail(item: Item, now: number) {
    const { automation } = item;
    const { definition } = automation;
    const id = definition.id;
    const state = this.rows[id];
    const form = this.form(id);
    const fields = bound(automation);
    const own = this.runsOf[id] ?? [];

    return html`<div
      class="details"
      data-row=${`details:${id}`}
      data-details=${id}
      data-fields=${fields.join(",")}
    >
      <div class="page-title">
        ${
          this.narrow
            ? html`<gw-button
                class="back"
                size="small"
                appearance="plain"
                variant="neutral"
                labels="hide"
                label="Back to the automations"
                title="Back to the automations"
                icon=${phCaretLeft}
                data-back
                autofocus
                @click=${() => this.back()}
                >Back to the automations</gw-button
              >`
            : nothing
        }
        <h2>${definition.title}</h2>
        <gw-switch
          label=${automation.enabled ? "On" : "Off"}
          data-detail-switch
          .checked=${live(automation.enabled)}
          ?disabled=${state?.busy === "switch"}
          @change=${(event: Event) =>
            this.setEnabled(automation, checkedOf(event))}
        ></gw-switch>
        ${
          this.narrow
            ? nothing
            : html`<gw-button
                size="small"
                appearance="plain"
                variant="neutral"
                data-action="close"
                @click=${() => this.back()}
                >Close</gw-button
              >`
        }
      </div>
      <p class="muted">${definition.description}</p>
      <div class="actions">
        ${
          fields.includes("repo")
            ? html`<gw-input
                size="small"
                class="grow"
                placeholder="owner/repo"
                label="Repository"
                label-hidden
                data-input="repo"
                .value=${form.repo}
                @input=${(event: Event) =>
                  this.edit(id, { repo: valueOf(event) })}
              ></gw-input>`
            : nothing
        }
        ${
          fields.includes("target")
            ? html`<gw-input
                size="small"
                class="grow"
                placeholder="Pull request, branch or range"
                label="Pull request, branch or range"
                label-hidden
                data-input="target"
                .value=${form.target}
                @input=${(event: Event) =>
                  this.edit(id, { target: valueOf(event) })}
              ></gw-input>`
            : nothing
        }
        <gw-button
          size="small"
          data-action="run"
          ?loading=${state?.busy === "run"}
          @click=${() => this.runByHand(automation)}
          >Run now</gw-button
        >
        <gw-button
          appearance="outlined"
          size="small"
          data-action="try"
          ?loading=${state?.busy === "try"}
          @click=${() => this.tryIt(automation)}
          >Try it</gw-button
        >
        <gw-button
          appearance="outlined"
          variant="neutral"
          size="small"
          data-action="history"
          @click=${() => this.history(id)}
          >History in the Log</gw-button
        >
      </div>
      ${
        state?.decision === undefined
          ? nothing
          : html`<gw-alert
              tone=${GateDecision.guards.Refused(state.decision) ? "warning" : "info"}
              data-row=${`decision:${id}`}
              data-decision=${state.decision._tag}
              data-reason=${GateDecision.guards.Refused(state.decision) ? state.decision.reason : ""}
            >
              ${decisionWords(state.decision)}
            </gw-alert>`
      }
      ${state?.trial === undefined ? nothing : this.trialView(automation, state.trial)}
      ${
        state?.error === undefined
          ? nothing
          : html`<gw-alert tone="danger" data-row=${`error:${id}`}
              >${state.error}</gw-alert
            >`
      }
      <div class="sections">
        <section>
          <h3>When it runs</h3>
          <gw-facts>
            <dt>Triggers</dt>
            <dd>
              <ul>
                ${definition.triggers.map((trigger) => html`<li>${triggerWords(trigger)}</li>`)}
              </ul>
            </dd>
            <dt>When</dt>
            <dd>${whenWords(definition.when)}</dd>
            <dt>Bursts</dt>
            <dd>${coalesceWords(definition.coalesce)}</dd>
            <dt>Last run</dt>
            <dd>
              ${
                item.at === undefined
                  ? "Never run"
                  : html`${ago(item.at, now)} ${outcomeChip(item)}`
              }
            </dd>
            <dt>Next run</dt>
            <dd>
              ${
                automation.nextRun === undefined
                  ? "None planned"
                  : DateTime.toDate(automation.nextRun).toLocaleString()
              }
            </dd>
            <dt>Coordinator</dt>
            <dd>${this.viewNow().order.labelOf(definition.coordinator)}</dd>
            ${
              definition.machine === undefined
                ? nothing
                : html`<dt>Machine</dt>
                    <dd>${this.machineName(definition.machine)}</dd>`
            }
            ${
              definition.prefer === undefined || definition.prefer.length === 0
                ? nothing
                : html`<dt>Preferred machines</dt>
                    <dd>
                      ${definition.prefer
                        .map((machine) => this.machineName(machine))
                        .join(", then ")}
                    </dd>`
            }
            ${
              definition.source === undefined
                ? nothing
                : html`<dt>Source</dt>
                    <dd>
                      <gw-chip tone="warning" size="small"
                        >Imported from ${definition.source}</gw-chip
                      >
                    </dd>`
            }
            <dt>Definition</dt>
            <dd class="mono">${automation.path}</dd>
          </gw-facts>
        </section>
        <section>
          <h3>Open runs</h3>
          ${
            own.length === 0
              ? html`<p class="muted" data-empty="runs">No open runs.</p>`
              : html`<ul>
                  ${own.map(
                    (run) =>
                      html`<li
                        data-row=${`open-run:${run.id}`}
                        data-state=${run.state}
                      >
                        ${run.id}, ${run.state}, queued
                        ${since(DateTime.toEpochMillis(run.queuedAt), now)}
                        ago${foldedText(run)}
                      </li>`,
                  )}
                </ul>`
          }
        </section>
        <section class="wide">${this.editorView(automation)}</section>
      </div>
    </div>`;
  }

  /** A row's menu: the detail's switch and buttons. */
  private menuOf(automation: Automation): ReadonlyArray<RowAction> {
    const id = automation.definition.id;
    const busy = this.rows[id]?.busy;

    // The automation may have changed while the menu was open
    const latest = () =>
      this.automations.find((each) => each.definition.id === id) ?? automation;

    return [
      ...(busy === "switch"
        ? []
        : [
            {
              value: "enable",
              label: automation.enabled ? "Turn off" : "Turn on",
              run: () => this.setEnabled(latest(), !automation.enabled, "menu"),
            },
          ]),
      ...(busy === "run"
        ? []
        : [
            {
              value: "run",
              label: "Run now",
              run: () => this.runByHand(latest(), "menu"),
            },
          ]),
      ...(busy === "try"
        ? []
        : [
            {
              value: "try",
              label: "Try it",
              // What a trial comes to only shows in the detail
              run: () => {
                this.pick(id);
                this.tryIt(latest());
              },
            },
          ]),
      {
        value: "history",
        label: "History",
        separator: true,
        run: () => this.history(id),
      },
      {
        value: "edit",
        label: "Edit",
        run: () => {
          this.pick(id);
          this.reveal = id;

          // An editor already open keeps its draft
          if (this.editor?.id !== id) this.openEditor(latest());
          else this.requestUpdate();
        },
      },
    ];
  }

  private history(id: AutomationId) {
    this.open.value?.open({ area: "log", params: { automation: id } });
  }

  private filter(patch: Partial<Filters>) {
    this.filters = { ...this.filters, ...patch };
    storage.set(filtersKey, {
      ...(this.filters.owner !== undefined && { owner: this.filters.owner }),
      ...(this.filters.states.length > 0 && { states: this.filters.states }),
      ...(this.filters.kinds.length > 0 && { kinds: this.filters.kinds }),
    });
  }

  /** The table's search, filters and folding are its own: what stays of them is kept here. */
  private readonly onTableChange = (event: Event) => {
    const table = this.table.value;

    // A switch's or select's `change` comes through the table too
    if (table === undefined || event.composedPath()[0] !== table) return;

    const next = filtersFrom(table.query, table.filterValues);

    if (JSON.stringify(next) !== JSON.stringify(this.filters)) {
      this.peeked = [];
      this.filter(next);

      return;
    }

    if (filtering(this.filters)) {
      this.peeked = table.toggledGroups;

      return;
    }

    this.folded = flipped(table.toggledGroups, this.groups);
    storage.set(foldedKey, this.folded.length === 0 ? undefined : this.folded);
  };

  private readonly onRowPress = (event: CustomEvent<{ value: string }>) => {
    const entry = this.entries.get(event.detail.value);

    if (entry !== undefined) this.pick(entry.item.automation.definition.id);
  };

  private readonly onRowMenu = (
    event: CustomEvent<{ value: string; item: string }>,
  ) => {
    const entry = this.entries.get(event.detail.value);

    if (entry !== undefined)
      this.menuOf(entry.item.automation)
        .find((action) => action.value === event.detail.item)
        ?.run();
  };

  /** A row's menu, which the table asks for as it needs it. */
  private readonly menu = (row: TableRow): ReadonlyArray<MenuItem> => {
    const entry = this.entries.get(String(row["id"]));

    return entry !== undefined
      ? this.menuOf(entry.item.automation).map(({ run: _run, ...item }) => item)
      : [];
  };

  /** A coordinator's mark; none for a machine's group or "By repository". */
  private readonly markOf = memoised(
    (marks: Marks | undefined, names: Readonly<Record<string, string>>) =>
      (owner: string) => {
        const name = names[owner];

        return name === undefined ? undefined : markFor(marks, owner, name);
      },
  );

  private readonly columns = memoised(
    (markOf: (owner: string) => MarkData | undefined) =>
      columnsOf(
        {
          entry: (row) => this.entries.get(String(row["id"])),
          now: () => Date.now(),
          setEnabled: (automation, enabled) =>
            this.setEnabled(automation, enabled),
        },
        (group) => this.groupLabel(group),
        (rows, shown) => this.failing(rows, shown),
        markOf,
      ),
  );

  private groupLabel(group: string) {
    const machine = machineOf(group);

    if (machine !== undefined)
      return machineLabel(
        this.machineNames(this.moving.value?.machines ?? noMachines),
        machine,
      );

    return group === "by-repo" ? "By repository" : (this.names[group] ?? group);
  }

  /** What a folded group says beside its name: how many of its rows failed. */
  private failing(rows: ReadonlyArray<TableRow>, shown?: Node | string) {
    const count = failingIn(rows);
    const group = String(rows[0]?.["group"] ?? "");

    if (count === 0 || !this.foldedNow().includes(group)) return undefined;

    const chip =
      shown instanceof HTMLElement ? shown : document.createElement("gw-chip");

    chip.setAttribute("size", "xs");
    chip.setAttribute("tone", "danger");
    chip.textContent = `${count} failing`;

    return chip;
  }

  /** The groups folded now: while anything filters, only those folded since. */
  private foldedNow() {
    return filtering(this.filters)
      ? this.peeked
      : this.foldedOf(this.folded, this.groups);
  }

  private tableView(view: ReturnType<typeof this.view>, now: number) {
    const { rows, entries } = this.tableRows(
      view.items,
      this.rows,
      this.machineNames(this.moving.value?.machines ?? noMachines),
      Math.floor(now / 15_000),
    );

    this.entries = entries;
    this.groups = this.groupsIn(rows);

    const markOf = this.markOf(this.marks.value, this.names);

    return html`<gw-table
      ${ref(this.table)}
      label="Automations"
      row-key="id"
      group="group"
      contained
      fill
      pressable-rows
      current-row=${this.selected ?? ""}
      menu-trigger="always"
      search="always"
      search-label="Search title or id"
      filters-label="Automation filters"
      count-label="{count} automations"
      clear-label="Clear filters"
      empty-label="No automations"
      no-match-label="No automation matches"
      no-filter-match-label="No automation matches"
      .columns=${this.columns(markOf)}
      .rows=${rows}
      .menu=${this.menu}
      .filters=${this.filterSets(view.items, view.order, markOf)}
      .filterValues=${this.filterValues(this.filters)}
      .query=${this.filters.query}
      .toggledGroups=${this.foldedNow()}
      @change=${this.onTableChange}
      @row-press=${this.onRowPress}
      @menu-select=${this.onRowMenu}
    ></gw-table>`;
  }

  private list(view: ReturnType<typeof this.view>, now: number) {
    if (view.items.length > 0 || this.parks.length > 0)
      return this.tableView(view, now);

    return this.load === "loading"
      ? html`<gw-skeleton-lines
          lines="6"
          data-empty
          aria-busy="true"
        ></gw-skeleton-lines>`
      : html`<gw-empty-state class="empty" data-empty heading="No automations"
          >Definitions in the wiki show here.</gw-empty-state
        >`;
  }

  /** The repositories parked as a whole: not automations, so under the table rather than in it. */
  private parkedRepositories() {
    const parks = this.parks.filter((park) => park.automation === undefined);

    if (parks.length === 0) return nothing;

    return html`<gw-expansion
      class="parks"
      heading=${`Parked repositories (${parks.length})`}
    >
      <ul>
        ${parks.map(
          (park) =>
            html`<li data-row=${`park:${park.repo}:`}>
              <span
                >${withMark(
                  markFor(this.marks.value, park.repo, park.repo),
                  park.repo,
                )}</span
              ><span>${park.reason}</span>
            </li>`,
        )}
      </ul>
    </gw-expansion>`;
  }

  override render() {
    const now = Date.now();
    const view = this.viewNow();
    const item = view.items.find((found) => found.id === this.selected);

    return html`
      ${
        this.load === "unreachable"
          ? html`<gw-alert tone="warning" urgent
              >The server didn't answer. Trying again.</gw-alert
            >`
          : nothing
      }
      <gw-split-layout
        page=${this.selected === undefined ? "list" : "detail"}
        list-alone
        list-width="48rem"
        storage-key=${widthKey}
        list-label="Automations"
        detail-label="Automation"
        @back=${this.onBack}
        @before-focus=${this.onBeforeFocus}
        @toggle=${this.leaving.onToggle}
      >
        <div class="list" slot="list" data-pane="list">
          ${this.list(view, now)} ${this.parkedRepositories()}
        </div>
        <div slot="detail" data-pane="detail">
          ${this.leaving.draw(
            this.selected === undefined,
            this.selected === undefined
              ? nothing
              : item === undefined
                ? this.load === "loading"
                  ? html`<gw-skeleton-lines
                      lines="6"
                      aria-busy="true"
                    ></gw-skeleton-lines>`
                  : html`<gw-empty-state
                      class="empty"
                      heading="That automation isn't there"
                      data-empty="missing"
                      ><gw-button
                        size="small"
                        appearance="outlined"
                        variant="neutral"
                        @click=${() => this.back()}
                        >Back to the list</gw-button
                      ></gw-empty-state
                    >`
                : this.detail(item, now),
          )}
        </div>
      </gw-split-layout>
    `;
  }

  override updated() {
    this.dataset["load"] = this.load;
    this.dataset["selected"] = this.selected ?? "";
    this.dataset["query"] = this.filters.query;
    this.dataset["owner"] = this.filters.owner ?? "";
    this.dataset["states"] = this.filters.states.join(",");
    this.dataset["kinds"] = this.filters.kinds.join(",");
    this.dataset["folded"] = this.foldedNow().join(",");
    this.dataset["page"] = this.narrow
      ? this.selected === undefined
        ? "list"
        : "detail"
      : "split";

    // Edit from a row's menu: the editor sits below the fold of the detail
    this.revealEditor();

    // The detail's own page holds the focus, so Escape reaches it
    if (this.focusBack && this.narrow && this.selected !== undefined) {
      this.focusBack = false;
      this.found("[data-back]")?.focus();
    }
  }
}

customElements.define("upkeep-automations", AutomationsSheet);
