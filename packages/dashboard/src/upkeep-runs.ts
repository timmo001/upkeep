/**
 * `upkeep-runs`: the latest runs, of every job or the one in `job`, as one
 * list, newest first, kept up to date while it's on screen. A run's whole row
 * opens it, with its log. Beside the table's search, a Filters button opens a
 * sheet of filters, as the inbox's does, each on shown as a chip that takes
 * it off. A date there narrows the list to one day's runs, which the server
 * picks, so any day can be looked at without scrolling back to it, and Still
 * open keeps only the failures nothing has settled yet. Every filter offers
 * each value it can take, not only those the runs shown have. Until the State
 * filter is changed, only the runs waiting, going or failed show; presets
 * beside Filters pick the State filter in one press. The default and the
 * presets for failures leave out heal runs whose failure has been settled,
 * and commands that failed, seen as they happened, since nothing about them
 * waits on you. The default also leaves out runs queued for a machine that's
 * offline, which can't start until it's back; the Offline preset shows only
 * those. The filters
 * are kept in the page's query, so a link keeps them; the table's own view
 * state stays in groundwork's shared store.
 * Older runs load a page at a time as the table scrolls to its end. With
 * `state`, it shows only the runs of every job in that state, such as the
 * running ones on Home, in the same table without the filters.
 */
import { GwCheckbox } from "@timmo001/groundwork-ui/gw-checkbox.ts";
import {
  type DatePreset,
  GwDatePicker,
} from "@timmo001/groundwork-ui/gw-date-picker.ts";
import { GwFilter } from "@timmo001/groundwork-ui/gw-filter.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import type {
  TableColumn,
  TableRow,
} from "@timmo001/groundwork-ui/gw-table.ts";
import { Domain } from "@upkeep/api";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement } from "lit";
import { ref } from "lit/directives/ref.js";
import { always, AtomController, registry } from "./AtomController.ts";
import { downWorkers, waitsOffline, workerFor } from "./machines.ts";
import {
  phBookBookmark,
  phBriefcase,
  phCheckCircle,
  phClockCounterClockwise,
  phFunnelSimple,
  phPlay,
  phTerminalWindow,
  phX,
} from "./icons.ts";
import {
  attentionBadge,
  capitalise,
  duration,
  empty,
  externalLink,
  fillWindow,
  jobName,
  Kept,
  repoLink,
  shared,
  stateBadge,
  stateLabel,
  time,
  trackedOf,
  view,
} from "./ui.ts";
import { type CellContent, type CellSize, cell } from "./upkeep-cell.ts";
import {
  agents,
  jobHref,
  jobs,
  olderRuns,
  olderRunsKey,
  repos,
  runHref,
  runs,
  runsOn,
  runsIn,
  runsOnKey,
  runsPage,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-date-picker.ts";
import "@timmo001/groundwork-ui/define/gw-filter.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-sheet.ts";
import "@timmo001/groundwork-ui/define/gw-table.ts";

/** Each filter of the runs, by the query parameter it's kept under. */
type FilterId = "state" | "job" | "trigger" | "repo" | "worker";

/** A value a filter can take, with its name. */
interface Choice {
  readonly value: string;
  readonly label: string;
}

interface RunFilter {
  readonly id: FilterId;
  readonly label: string;
  /** Its values in the plural, for its search field. */
  readonly many: string;
  readonly icon: string;
  /** A run's value for the filter, with its name, or null when it has none. */
  readonly of: (run: Domain.Run) => Choice | null;
  /**
   * Every value it can take, given the jobs there are, so one no run has yet
   * can still be picked.
   */
  readonly every?: (jobs: ReadonlyArray<string>) => ReadonlyArray<Choice>;
}

const runFilters: ReadonlyArray<RunFilter> = [
  {
    id: "state",
    label: "State",
    many: "states",
    icon: phCheckCircle,
    of: (run) => ({ value: run.state, label: stateLabel(run.state) }),
    every: () =>
      Domain.RunState.literals.map((state) => ({
        value: state,
        label: stateLabel(state),
      })),
  },
  {
    id: "job",
    label: "Job",
    many: "jobs",
    icon: phBriefcase,
    of: (run) => ({ value: run.job, label: jobName(run.job) }),
    every: (jobs) => jobs.map((job) => ({ value: job, label: jobName(job) })),
  },
  {
    id: "trigger",
    label: "Trigger",
    many: "triggers",
    icon: phPlay,
    of: (run) => ({ value: run.trigger, label: capitalise(run.trigger) }),
    every: () =>
      Domain.Trigger.literals.map((trigger) => ({
        value: trigger,
        label: capitalise(trigger),
      })),
  },
  {
    id: "repo",
    label: "Repository",
    many: "repositories",
    icon: phBookBookmark,
    of: (run) => {
      const repo = run.release?.repo ?? run.repo ?? null;

      return repo === null ? null : { value: repo, label: repo };
    },
  },
  {
    id: "worker",
    label: "Worker",
    many: "workers",
    icon: phTerminalWindow,
    of: (run) =>
      run.worker === null ? null : { value: run.worker, label: run.worker },
  },
];

/**
 * A filter's options: every value it can take, then any other the runs have,
 * each with how many runs have it.
 */
const optionsOf = (
  filter: RunFilter,
  list: ReadonlyArray<Domain.Run>,
  jobs: ReadonlyArray<string>,
) => {
  const counts = new Map<string, { label: string; count: number }>(
    (filter.every?.(jobs) ?? []).map(({ value, label }) => [
      value,
      { label, count: 0 },
    ]),
  );

  for (const run of list) {
    const value = filter.of(run);

    if (value === null) continue;

    const seen = counts.get(value.value);

    counts.set(value.value, {
      label: value.label,
      count: (seen?.count ?? 0) + 1,
    });
  }

  return [...counts]
    .map(([value, { label, count }]) => ({ value, label, count }))
    .toSorted((a, b) => a.label.localeCompare(b.label));
};

/**
 * The filters are kept in the page's query, such as
 * `?state=failed,needs-you&day=2026-11-15`, so a link to the page keeps them.
 */
const query = () => new URLSearchParams(location.search);

/** The values a query parameter lists, or none when it isn't there. */
const listedAt = (param: string) =>
  query()
    .get(param)
    ?.split(",")
    .filter((value) => value !== "");

/**
 * Sets each query parameter to its value, or takes it off for null, in place
 * of the page's history entry, so the back button doesn't step through every
 * filter change.
 */
const setQuery = (part: ReadonlyMap<string, string | null>) => {
  const url = new URL(location.href);

  for (const [param, value] of part) {
    if (value === null) url.searchParams.delete(param);
    else url.searchParams.set(param, value);
  }

  history.replaceState(history.state, "", url);
};

const sameValues = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((value) => b.includes(value));

/**
 * The states the runs show until someone changes the filter: what's waiting
 * or going, and the failures nothing has settled yet. Runs that passed, were
 * settled or did nothing are a pick away.
 */
const shownByDefault: ReadonlySet<string> = new Set<Domain.RunState>([
  "queued",
  "running",
  ...Domain.openStates,
]);

/**
 * What a preset does with the runs queued for a machine that's offline:
 * leaves them out, shows only them, or keeps them with the rest.
 */
type Offline = "hide" | "only" | "keep";

/**
 * A quick pick of the State filter beside Filters, by the states it shows:
 * none for the default, which takes the filter off. `done` keeps the failed
 * runs nothing waits on: heal runs whose failure has been settled, and
 * commands', seen as they happened.
 */
interface Preset {
  readonly value: string;
  readonly label: string;
  readonly hint: string;
  readonly states: ReadonlyArray<Domain.RunState> | null;
  readonly done: boolean;
  readonly offline: Offline;
}

/** Whether a failed run is one nothing waits on, as `Preset.done` says. */
const isDone = (run: Domain.Run) =>
  run.heal === null
    ? Domain.isOpen(run) && !Domain.isStillOpen(run)
    : run.settledBy != null;

const presets: ReadonlyArray<Preset> = [
  {
    value: "default",
    label: "Default",
    hint: "Queued, running and failures nothing has settled, without the runs waiting for a machine that's offline",
    states: null,
    done: false,
    offline: "hide",
  },
  {
    value: "everything",
    label: "Everything",
    hint: "Every run, whatever its state",
    states: Domain.RunState.literals,
    done: true,
    offline: "keep",
  },
  {
    value: "failures",
    label: "Failures",
    hint: "Failures nothing has settled, healing or not",
    states: Domain.openStates,
    done: false,
    offline: "keep",
  },
  {
    value: "waiting",
    label: "Waiting on you",
    hint: "Needs you and parked",
    states: ["needs-you", "parked"],
    done: false,
    offline: "keep",
  },
  {
    value: "running",
    label: "Running",
    hint: "Queued and running",
    states: ["queued", "running"],
    done: true,
    offline: "keep",
  },
  {
    value: "offline",
    label: "Offline",
    hint: "Queued for a machine that's offline, which start once it's back",
    states: ["queued"],
    done: true,
    offline: "only",
  },
];

/**
 * The preset the State filter's chosen states are, with only the runs for
 * offline machines when `offline`, or none.
 */
const presetOf = (
  chosen: ReadonlyArray<string> | undefined,
  offline: boolean,
) =>
  presets.find(
    (preset) =>
      (preset.offline === "only") === offline &&
      (preset.states === null
        ? chosen === undefined
        : chosen !== undefined && sameValues(chosen, preset.states)),
  );

/**
 * The release a run is for, or the one repository it was narrowed to, which
 * links to its page when it's tracked, marked when it's one of a batch,
 * which its job's page shows the progress of.
 */
const release = (run: Domain.Run, tracked: ReadonlySet<string>) =>
  run.release !== null
    ? externalLink(run.release.url, `${run.release.repo}@${run.release.tag}`)
    : run.repo == null
      ? ""
      : html`${repoLink(run.repo, tracked)}
        ${
          run.batch == null
            ? null
            : html`<div class="muted">
                <a
                  href=${jobHref(run.job)}
                  title="One of a batch, a run for each repository"
                  >in a batch</a
                >
              </div>`
        }`;

/** The local day a time falls on, as `YYYY-MM-DD`, as the date filter keeps it. */
const dayOf = (millis: number) => {
  const date = new Date(millis);

  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
};

const dayFormat = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
  day: "numeric",
  month: "long",
});

/** Today's and yesterday's dates, which the date filter offers by name. */
const today = () => dayOf(Date.now());

const yesterday = () => {
  const date = new Date();

  return dayOf(date.setDate(date.getDate() - 1));
};

/** A day's name in the date filter's chip: Today, Yesterday, or its date. */
const dayLabel = (day: string) => {
  if (day === today()) return "Today";

  if (day === yesterday()) return "Yesterday";

  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);

  return dayFormat.format(new Date(year, month - 1, date));
};

/** Whether text is a date the filter can use, `YYYY-MM-DD`. */
const isDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);

/** The days under the date filter's calendar, as there are no runs tomorrow. */
const datePresets: ReadonlyArray<DatePreset> = [
  { label: "Yesterday", days: -1 },
  { label: "Today", days: 0 },
];

/** No rows, the same array each time, for the table while runs load. */
const noRows: TableRow[] = [];

export class UpkeepRuns extends LitElement {
  static override properties = {
    job: {},
    state: {},
  };

  static override styles = [
    shared,
    css`
      /* Each run's row opens it, through the link on its state */
      gw-table::part(row) {
        position: relative;
        cursor: pointer;
      }

      gw-sheet {
        --gw-filter-inset: var(--gw-space-4);
      }

      .field {
        display: grid;
        gap: var(--gw-space-2);
        padding-inline: var(--gw-filter-inset);
      }
    `,
  ];

  /** The job to show the runs of, or every job's when empty. */
  declare job: string;

  /**
   * One state to show only the runs of every job in, without the filters,
   * such as the running ones on Home, or none for the whole list.
   */
  declare state: Domain.RunState | "";

  #sheet: GwSheet | undefined;

  constructor() {
    super();
    this.job = "";
    this.state = "";
  }

  /** The day the list is narrowed to, `YYYY-MM-DD`, or every day when empty. */
  get #day() {
    const day = query().get("day") ?? "";

    return isDay(day) ? day : "";
  }

  /** Whether the list keeps only the failures nothing has settled yet. */
  get #open() {
    return query().has("open");
  }

  // One state's runs, one day's, or only the open failures, come from the
  // server, so none is lost under newer runs and a day long past shows
  // without paging back to it
  readonly #runs = new AtomController(
    this,
    () =>
      this.state !== ""
        ? runsIn(this.state)
        : this.#day === "" && !this.#open
          ? runs(this.job)
          : runsOn(runsOnKey(this.job, this.#day, this.#open)),
    always,
  );

  readonly #jobs = new AtomController(this, () => jobs, always);

  readonly #repos = new AtomController(this, () => repos, always);

  readonly #workers = new AtomController(this, () => agents, always);

  /** Whether the list keeps only the runs queued for an offline machine. */
  get #offlineOnly() {
    return query().has("offline");
  }

  /** The workers that haven't asked for work lately. */
  #down() {
    return downWorkers(
      AsyncResult.isSuccess(this.#workers.value)
        ? this.#workers.value.value
        : [],
    );
  }

  /** The runs each older page was loaded before, oldest page last. */
  #cursors: string[] = [];

  /** The states the older pages keep, all of them when empty. */
  #states: ReadonlyArray<string> = [];

  /** Each older page's subscription, which keeps it loaded. */
  #pages: Array<() => void> = [];

  /**
   * Every run shown once older pages are loaded, by id, so a run the latest
   * page drops as new runs arrive stays rather than leaving a gap above the
   * older pages.
   */
  #kept = new Map<string, Domain.Run>();

  /** Forgets the older pages, for another job's runs or when it's gone. */
  #resetPages() {
    for (const unsubscribe of this.#pages) unsubscribe();

    this.#pages = [];
    this.#cursors = [];
    this.#states = [];
    this.#kept = new Map();
  }

  /** An older page's runs, as loaded so far. */
  #page(before: string) {
    return registry.get(
      olderRuns(
        olderRunsKey(this.job, before, this.#states, this.#day, this.#open),
      ),
    );
  }

  override willUpdate(changed: Map<PropertyKey, unknown>) {
    if (changed.has("job")) this.#resetPages();
  }

  /** The back and forward buttons bring back the filters in their query. */
  readonly #onPopState = () => {
    this.#resetPages();
    this.requestUpdate();
  };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("popstate", this.#onPopState);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("popstate", this.#onPopState);
    this.#resetPages();
  }

  /** The older pages' runs loaded so far, oldest page last. */
  #older() {
    return this.#cursors.flatMap((before) => {
      const page = this.#page(before);

      return AsyncResult.isSuccess(page) ? page.value : [];
    });
  }

  /**
   * The latest runs with the older pages under them, newest first, as the
   * server orders them.
   */
  #merged(latest: ReadonlyArray<Domain.Run>) {
    if (this.#cursors.length === 0) return latest;

    for (const run of [...this.#older(), ...latest]) {
      this.#kept.set(run.id, run);
    }

    return [...this.#kept.values()].toSorted(
      (a, b) =>
        b.queuedAt - a.queuedAt || Number(a.id < b.id) - Number(a.id > b.id),
    );
  }

  /**
   * Whether there may be older runs to load: the last page came back full,
   * or is still loading. A page that failed stops the loading.
   */
  #hasMore(latest: ReadonlyArray<Domain.Run>) {
    const last = this.#cursors.at(-1);

    if (last === undefined) return latest.length >= runsPage;

    const page = this.#page(last);

    if (AsyncResult.isSuccess(page)) return page.value.length >= runsPage;

    return !AsyncResult.isFailure(page);
  }

  /**
   * Loads the page of runs before the oldest shown, once, in only the
   * `states` the table shows, so a filter that hides most runs doesn't page
   * through all of them to fill the view.
   */
  #loadOlder(all: ReadonlyArray<Domain.Run>, states: ReadonlyArray<string>) {
    // Pages loaded for other states hold the wrong runs, so they start again
    if (!sameValues(states, this.#states)) {
      this.#resetPages();
      this.#states = states;
    }

    const oldest = all.at(-1);

    if (oldest === undefined || this.#cursors.includes(oldest.id)) return;

    this.#cursors = [...this.#cursors, oldest.id];
    this.#pages.push(
      registry.subscribe(
        olderRuns(
          olderRunsKey(this.job, oldest.id, states, this.#day, this.#open),
        ),
        () => this.requestUpdate(),
      ),
    );
    this.requestUpdate();
  }

  /**
   * The states the server keeps for older pages: the ones chosen, or those
   * shown by default.
   */
  #serverStates(chosen: ReadonlyArray<string> | undefined) {
    return (
      chosen ??
      Domain.RunState.literals.filter((state) => shownByDefault.has(state))
    );
  }

  #laneOf(job: string) {
    const known = AsyncResult.isSuccess(this.#jobs.value)
      ? this.#jobs.value.value
      : [];

    return known.find((item) => item.id === job)?.lane ?? "repos";
  }

  /** Where the table keeps its own view state, such as its sort. */
  get #storageKey() {
    if (this.state !== "") return `upkeep.${this.state}-runs.table`;

    return this.job === "" ? "upkeep.runs.table" : "upkeep.job-runs.table";
  }

  /**
   * What a filter shows until someone changes it: everything, but only the
   * runs waiting, going or failed, on every job's page and one job's alike.
   */
  #defaultOf(filter: RunFilter, values: ReadonlyArray<string>) {
    return filter.id === "state"
      ? values.filter((value) => shownByDefault.has(value))
      : [];
  }

  /** Keeps a filter's new value, or forgets it when it's back to its default. */
  #choose(
    filter: RunFilter,
    value: ReadonlyArray<string>,
    fallback: ReadonlyArray<string>,
  ) {
    setQuery(
      new Map([
        [filter.id, sameValues(value, fallback) ? null : value.join(",")],
      ]),
    );

    // Older pages were loaded for the states shown before
    if (filter.id === "state") this.#resetPages();

    this.requestUpdate();
  }

  /** Takes a filter off, back to its default. */
  #off(filter: RunFilter) {
    setQuery(new Map([[filter.id, null]]));

    if (filter.id === "state") this.#resetPages();

    this.requestUpdate();
  }

  /** Shows a preset's states, or takes the State filter off for the default. */
  #setPreset({ states, offline }: Preset) {
    setQuery(
      new Map([
        ["state", states === null ? null : states.join(",")],
        ["offline", offline === "only" ? "" : null],
      ]),
    );

    // Older pages were loaded for the states shown before
    this.#resetPages();
    this.requestUpdate();
  }

  /** Narrows the list to the failures still open, or shows every run. */
  #setOpen(open: boolean) {
    setQuery(new Map([["open", open ? "" : null]]));

    // Older pages were loaded for the runs shown before
    this.#resetPages();
    this.requestUpdate();
  }

  /** Takes off keeping only the runs queued for an offline machine. */
  #showOnline() {
    setQuery(new Map([["offline", null]]));
    this.requestUpdate();
  }

  /** Narrows the list to one day's runs, or every day's with none. */
  #setDay(day: string) {
    setQuery(new Map([["day", isDay(day) ? day : null]]));

    // Older pages were loaded for the day shown before
    this.#resetPages();
    this.requestUpdate();
  }

  /**
   * The date filter: a calendar to pick a day from, with yesterday and today
   * a click away under it. Its chip takes it off.
   */
  #dateFilter() {
    return html`<div class="field">
      <gw-date-picker
        label="Date"
        placeholder="Every day"
        max=${today()}
        presets
        .presetOptions=${datePresets}
        .value=${this.#day}
        @change=${(event: Event) =>
          this.#setDay(
            event.currentTarget instanceof GwDatePicker
              ? event.currentTarget.value
              : "",
          )}
      ></gw-date-picker>
    </div>`;
  }

  /**
   * The Still open filter: only the failures nothing has settled yet, as a
   * later run of the same job and scope passing is what settles one. A
   * command's failure was seen as it happened, so it's never still open.
   */
  #openFilter() {
    return html`<div class="field">
      <gw-switch
        label="Still open"
        hint="Only failures a later run hasn't passed since"
        ?checked=${this.#open}
        @change=${(event: Event) =>
          this.#setOpen(
            event.currentTarget instanceof GwCheckbox &&
              event.currentTarget.checked,
          )}
      ></gw-switch>
    </div>`;
  }

  /**
   * The State presets, then the Filters button beside the table's search,
   * counting the filters that are on, with a chip for each that takes it
   * off, and the sheet it opens, as the inbox's filters work.
   */
  #toolbar(
    filters: ReadonlyArray<{
      readonly filter: RunFilter;
      readonly options: ReadonlyArray<{
        readonly value: string;
        readonly label: string;
        readonly count: number;
      }>;
      readonly value: ReadonlyArray<string>;
      readonly fallback: ReadonlyArray<string>;
      readonly on: boolean;
      readonly shown: boolean;
    }>,
    offline: number,
  ) {
    const on = filters.filter((each) => each.on);
    const day = this.#day;
    const open = this.#open;
    const offlineOnly = this.#offlineOnly;

    const count =
      on.length + (day === "" ? 0 : 1) + (open ? 1 : 0) + (offlineOnly ? 1 : 0);

    // The button and its chips share one size, so neither dwarfs the other.
    // Offline counts its runs, so the ones the default leaves out are seen
    return html`<gw-segmented
        slot="toolbar"
        size="small"
        overflow
        label="Show"
        value=${presetOf(listedAt("state"), offlineOnly)?.value ?? ""}
        .options=${presets.map(({ value, label, hint }) => ({
          value,
          label:
            value === "offline" && offline > 0
              ? `${label} (${offline})`
              : label,
          hint,
        }))}
        @change=${(event: Event) => {
          const picked = presets.find(
            ({ value }) =>
              event.currentTarget instanceof GwSegmented &&
              value === event.currentTarget.value,
          );

          if (picked !== undefined) this.#setPreset(picked);
        }}
      ></gw-segmented>
      <gw-button
        slot="toolbar"
        size="small"
        appearance=${count > 0 ? "accent" : "outlined"}
        variant=${count > 0 ? "brand" : "neutral"}
        icon=${phFunnelSimple}
        @click=${() => this.#sheet?.toggle()}
        >${count > 0 ? `Filters (${count})` : "Filters"}</gw-button
      >
      ${
        open
          ? html`<gw-button
              slot="toolbar"
              size="small"
              appearance="outlined"
              variant="neutral"
              icon=${phX}
              label="Remove Still open"
              @click=${() => this.#setOpen(false)}
              >Still open</gw-button
            >`
          : null
      }
      ${
        offlineOnly
          ? html`<gw-button
              slot="toolbar"
              size="small"
              appearance="outlined"
              variant="neutral"
              icon=${phX}
              label="Remove Offline machines"
              @click=${() => this.#showOnline()}
              >Offline machines</gw-button
            >`
          : null
      }
      ${
        day === ""
          ? null
          : html`<gw-button
              slot="toolbar"
              size="small"
              appearance="outlined"
              variant="neutral"
              icon=${phX}
              label=${`Remove ${dayLabel(day)}`}
              @click=${() => this.#setDay("")}
              >${dayLabel(day)}</gw-button
            >`
      }
      ${on.map(({ filter, options, value }) => {
        const [only] = value;

        // The one value it's narrowed to by name, or how many
        const label =
          value.length === 1 && only !== undefined
            ? (options.find((option) => option.value === only)?.label ?? only)
            : `${value.length === 0 ? "All" : value.length} ${filter.many}`;

        return html`<gw-button
          slot="toolbar"
          size="small"
          appearance="outlined"
          variant="neutral"
          icon=${phX}
          label=${`Remove ${label}`}
          @click=${() => this.#off(filter)}
          >${label}</gw-button
        >`;
      })}
      <gw-sheet
        slot="toolbar"
        heading="Filters"
        ${ref((element) => {
          this.#sheet = element instanceof GwSheet ? element : undefined;
        })}
      >
        ${this.#dateFilter()} ${this.#openFilter()}
        ${filters.flatMap(({ filter, options, value, fallback, shown }) =>
          shown
            ? [
                html`<gw-filter
                  label=${filter.label}
                  icon=${filter.icon}
                  search-label=${`Search ${filter.many}`}
                  .options=${options}
                  .value=${value}
                  .defaultValue=${fallback}
                  @change=${(event: Event) =>
                    this.#choose(
                      filter,
                      event.currentTarget instanceof GwFilter
                        ? event.currentTarget.value
                        : [],
                      fallback,
                    )}
                ></gw-filter>`,
              ]
            : [],
        )}
      </gw-sheet>`;
  }

  /**
   * The runs as a table, newest first, with skeleton rows and the next page
   * loading at its end while `more`.
   */
  #table(all: ReadonlyArray<Domain.Run>, more: boolean) {
    // Every job is a choice on the runs of every job, but not on one job's
    const jobs =
      this.job === "" && AsyncResult.isSuccess(this.#jobs.value)
        ? this.#jobs.value.value.map((job) => job.id)
        : [];

    const filters = runFilters.map((filter) => {
      const options = optionsOf(filter, all, jobs);

      const fallback = this.#defaultOf(
        filter,
        options.map((option) => option.value),
      );

      const chosen = listedAt(filter.id);

      return {
        filter,
        options,
        value: chosen ?? fallback,
        fallback,
        on: chosen !== undefined,
        // A filter with one value has nothing to narrow, unless it's on
        shown: options.length > 1 || chosen !== undefined,
      };
    });

    // Older pages come from the server in only the states shown
    const states = this.#serverStates(listedAt("state"));
    const preset = presetOf(listedAt("state"), this.#offlineOnly);
    const done = preset?.done ?? true;

    // A run queued for a machine that's offline can't start until it's back
    const down = this.#down();
    const offlineRun = (run: Domain.Run) => waitsOffline(run, down);

    const offline: Offline = this.#offlineOnly
      ? "only"
      : (preset?.offline ?? "keep");

    const list = all.filter(
      (run) =>
        (!this.#open || Domain.isStillOpen(run)) &&
        (done || !isDone(run)) &&
        (offline === "keep" || (offline === "only") === offlineRun(run)) &&
        filters.every(({ filter, value }) => {
          const of = filter.of(run);

          return (
            value.length === 0 || (of !== null && value.includes(of.value))
          );
        }),
    );

    // The search always shows, so it doesn't come and go as the filters
    // narrow the rows
    return html`<gw-table
      storage-key=${this.#storageKey}
      label="Runs"
      contained
      ${fillWindow()}
      row-key="id"
      search="always"
      search-label="Search runs"
      empty-label="No runs match the filters"
      .more=${more}
      @more=${() => this.#loadOlder(all, states)}
      .columns=${this.#keptColumns(list, offlineRun)}
      .rows=${this.#rowsKept.of(JSON.stringify(list), () => this.#rows(list))}
    >
      ${this.#toolbar(filters, all.filter(offlineRun).length)}
    </gw-table>`;
  }

  /**
   * The runs in the one state `state` fixes, in the same table with none of
   * its filters, for a page such as Home that shows only those.
   */
  #fixedTable(state: Domain.RunState, list: ReadonlyArray<Domain.Run>) {
    return html`<gw-table
      storage-key=${this.#storageKey}
      label=${`${stateLabel(state)} runs`}
      row-key="id"
      search-label="Search runs"
      empty-label=${`No ${stateLabel(state).toLowerCase()} runs`}
      .columns=${this.#keptColumns(list, () => false)}
      .rows=${this.#rowsKept.of(JSON.stringify(list), () => this.#rows(list))}
    ></gw-table>`;
  }

  readonly #columnsKept = new Kept<TableColumn[]>();

  readonly #rowsKept = new Kept<TableRow[]>();

  /** The loading table's columns, kept so its skeleton rows aren't redrawn. */
  readonly #loadingColumns = new Kept<TableColumn[]>();

  /**
   * The columns, the same ones while what they draw is, so a redraw for
   * anything else leaves the rows be. The times they show move on once a
   * minute, when the page next redraws.
   */
  #keptColumns(
    list: ReadonlyArray<Domain.Run>,
    waitsOffline: (run: Domain.Run) => boolean,
  ) {
    const from = {
      list,
      job: this.job,
      tracked: [...trackedOf(this.#repos.value)],
      offline: list.flatMap((run) => (waitsOffline(run) ? [run.id] : [])),
      lanes: list.flatMap((run) =>
        run.state === "queued" ? [this.#laneOf(run.job)] : [],
      ),
      minute: Math.floor(Date.now() / 60_000),
    };

    return this.#columnsKept.of(JSON.stringify(from), () =>
      this.#columns(list, waitsOffline),
    );
  }

  /** The table's rows, by the values its sort and search go by. */
  #rows(list: ReadonlyArray<Domain.Run>): TableRow[] {
    return list.map((run) => ({
      id: run.id,
      state: run.state,
      job: jobName(run.job),
      trigger:
        run.heal === null
          ? run.trigger
          : `${run.trigger} ${jobName(run.heal.job)}`,
      summary: run.summary?.split("\n")[0] ?? "",
      release:
        run.release === null
          ? (run.repo ?? "")
          : `${run.release.repo}@${run.release.tag}`,
      worker: run.worker ?? "",
      queued: run.queuedAt,
    }));
  }

  /**
   * The table's columns, drawing the runs in `list`, with `waitsOffline`
   * marking the ones queued for a machine that's offline.
   */
  #columns(
    list: ReadonlyArray<Domain.Run>,
    waitsOffline: (run: Domain.Run) => boolean,
  ): TableColumn[] {
    const byId = new Map(list.map((run) => [run.id, run]));

    // Every column fits its content, holding the widest it has been, but the
    // summary, which takes the rest, and every row is one line, so the table
    // keeps its shape whichever rows are on screen and as runs move on
    const draw =
      (content: (run: Domain.Run) => CellContent, size: CellSize) =>
      (row: TableRow) => {
        const run = byId.get(String(row.id));

        return cell(run === undefined ? "" : content(run), size);
      };

    return [
      {
        id: "state",
        header: "State",
        cell: draw(
          (run) =>
            html`<a
              class="row-link"
              href=${runHref(run.id)}
              title="Open the run and its log"
              >${stateBadge(run.state)}</a
            >`,
          "fit",
        ),
      },
      ...(this.job === ""
        ? [
            {
              id: "job",
              header: "Job",
              cell: draw(
                (run: Domain.Run) =>
                  html`<a href=${jobHref(run.job)}>${jobName(run.job)}</a>`,
                "fit",
              ),
            },
          ]
        : []),
      {
        id: "trigger",
        header: "Trigger",
        cell: draw(
          (run) =>
            html`${capitalise(run.trigger)}${
              run.heal === null
                ? ""
                : html` of
                    <a href=${runHref(run.heal.of)}
                      >${jobName(run.heal.job)}</a
                    >`
            }`,
          "fit",
        ),
      },
      {
        id: "summary",
        header: "What it did",
        wide: true,
        cell: draw(
          (run) =>
            html`${Domain.waitsOnYou(run) ? attentionBadge : null}
            ${run.summary?.split("\n")[0] ?? ""}`,
          "fill",
        ),
      },
      {
        id: "release",
        header: "For",
        cell: draw((run) => release(run, trackedOf(this.#repos.value)), "fit"),
      },
      {
        id: "worker",
        header: "Worker",
        cell: draw(
          (run) =>
            waitsOffline(run)
              ? html`<span class="muted"
                  >waiting for ${workerFor(run)}, offline</span
                >`
              : run.state === "queued"
                ? html`<span class="muted"
                    >waiting in the ${this.#laneOf(run.job)} lane</span
                  >`
                : (run.worker ?? ""),
          "fit",
        ),
      },
      {
        id: "queued",
        header: "Queued",
        searchable: false,
        cell: draw((run) => time(run.queuedAt), "fit"),
      },
      {
        id: "took",
        header: "Took",
        sortable: false,
        searchable: false,
        cell: draw((run) => duration(run), "fit"),
      },
    ];
  }

  /**
   * The runs' table while they load: its search as it'll be, with skeleton
   * rows under its columns. Nothing listens for its `more`, and its toolbar
   * waits for the runs its filters count.
   */
  #loadingTable() {
    const { state } = this;

    return state === ""
      ? html`<gw-table
          storage-key=${this.#storageKey}
          label="Runs"
          contained
          ${fillWindow()}
          row-key="id"
          search="always"
          search-label="Search runs"
          more
          more-rows="8"
          .columns=${this.#loadingColumns.of(this.job, () =>
            this.#columns([], () => false),
          )}
          .rows=${noRows}
        ></gw-table>`
      : html`<gw-table
          storage-key=${this.#storageKey}
          label=${`${stateLabel(state)} runs`}
          row-key="id"
          search-label="Search runs"
          more
          more-rows="3"
          .columns=${this.#loadingColumns.of(this.job, () =>
            this.#columns([], () => false),
          )}
          .rows=${noRows}
        ></gw-table>`;
  }

  override render() {
    const { state } = this;

    if (state !== "") {
      return view(
        this.#runs.value,
        (list) => this.#fixedTable(state, list),
        this.#loadingTable(),
      );
    }

    return view(
      this.#runs.value,
      (latest) => {
        const all = this.#merged(latest);

        // A day with no runs keeps the table, so its filter can be changed
        return all.length === 0 && this.#day === ""
          ? empty(phClockCounterClockwise, "No runs yet.")
          : this.#table(all, this.#hasMore(latest));
      },
      this.#loadingTable(),
    );
  }
}

customElements.define("upkeep-runs", UpkeepRuns);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-runs": UpkeepRuns;
  }
}
