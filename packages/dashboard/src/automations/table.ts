/**
 * What the Automations sheet hands its `gw-table`: the rows as the table's
 * values, its columns, whose cells are drawn into nodes the table keeps and so
 * are updated in place, and its quick filters. The table searches, filters,
 * counts, sorts and groups them itself.
 */
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-table.ts";
import type {
  TableColumn,
  TableFilter,
  TableRow,
} from "@timmo001/groundwork-ui/gw-table.ts";
import type { Automation } from "@upkeep/api/automations/Schema";
import { DateTime } from "effect";
import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { since } from "../live/support.ts";
import { checkedOf } from "../search/sheet.ts";
import {
  groupOf,
  type Item,
  type Kind,
  kinds,
  nameOf,
  type Order,
  type Outcome,
  type RowEntry,
  type State,
  states,
} from "./list.ts";
import { shortTriggerWords, triggerWords } from "./schedule.ts";

export const outcomeLabel: Record<Outcome, string> = {
  ok: "ok",
  failed: "failed",
  held: "held",
  cancelled: "stopped",
};

const outcomeTone = {
  ok: "success",
  failed: "danger",
  held: "warning",
  cancelled: "neutral",
} as const satisfies Record<Outcome, string>;

const stateLabel: Record<State, string> = {
  on: "On",
  off: "Off",
  imported: "Imported",
  failing: "Failing",
  parked: "Parked",
};

const kindLabel: Record<Kind, string> = {
  schedule: "Schedule",
  event: "Event",
  hand: "By hand",
};

export const ago = (at: number, now: number) => {
  const found = since(at, now);

  return found === "now" ? "just now" : `${found} ago`;
};

const coming = (at: number, now: number) => {
  const found = since(now, at);

  return found === "now" ? "soon" : `in ${found}`;
};

export const outcomeChip = (item: Item) =>
  item.outcome === undefined
    ? nothing
    : html`<gw-chip
        size="xs"
        tone=${outcomeTone[item.outcome]}
        data-outcome=${item.outcome}
        >${outcomeLabel[item.outcome]}</gw-chip
      >`;

export interface Cells {
  readonly entry: (row: TableRow) => RowEntry | undefined;
  readonly now: () => number;
  readonly setEnabled: (automation: Automation, enabled: boolean) => void;
}

/** A cell kept from one draw of its row to the next, with Lit changing only what differs. */
const drawn =
  (cells: Cells, template: (entry: RowEntry) => TemplateResult) =>
  (row: TableRow, shown?: Node | string) => {
    const node =
      shown instanceof HTMLElement ? shown : document.createElement("span");

    const entry = cells.entry(row);

    render(entry === undefined ? nothing : template(entry), node);

    return node;
  };

const line =
  "display:flex;gap:var(--gw-space-2);align-items:center;min-width:0";

const cut =
  "min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";

const wrapped = "min-width:0;white-space:normal;overflow-wrap:break-word";

// One line cut off, or on as many as it needs once the table folds, where
// there's no tooltip to read it by: only the table's `display` says which
const named = (name: string) =>
  html`<span style="display:var(--gw-table-if-unfolded, contents)"
      ><span style=${cut}>${name}</span></span
    ><span style="display:var(--gw-table-if-folded, none)"
      ><span style=${wrapped}>${name}</span></span
    >`;

/** What marks an automation apart from its name. */
const marks = (item: Item) =>
  html`${
    item.imported
      ? html`<gw-chip size="xs" tone="warning" style="flex:none"
          >Imported</gw-chip
        >`
      : nothing
  }${
    item.parked
      ? html`<gw-chip size="xs" tone="warning" style="flex:none"
          >Parked</gw-chip
        >`
      : nothing
  }`;

const nameCell = ({ item, busy }: RowEntry) => {
  const { definition, enabled, nextRun, lastRun } = item.automation;

  // The marks sit beside the name, and lead the folded line on a phone
  return html`<span
    style=${line}
    data-row=${item.id}
    data-group=${groupOf(item)}
    data-title=${item.title}
    data-enabled=${enabled}
    data-busy=${busy ?? ""}
    data-source=${definition.source ?? ""}
    data-coordinator=${definition.coordinator}
    data-parked=${item.parked}
    data-outcome=${item.outcome ?? ""}
    data-next=${nextRun === undefined ? "" : DateTime.formatIso(nextRun)}
    data-last=${lastRun === undefined ? "" : DateTime.formatIso(lastRun)}
    >${named(nameOf(item))}<span
      style="display:var(--gw-table-if-unfolded, contents)"
      >${marks(item)}</span
    ></span
  >`;
};

const triggerCell = (entry: RowEntry) => {
  const { triggers } = entry.item.automation.definition;

  return html`<span style="display:var(--gw-table-if-folded, none)"
      >${marks(entry.item)} </span
    ><span title=${triggers.map(triggerWords).join("; ")}
      >${shortTriggerWords(triggers)}</span
    >`;
};

export const columnsOf = (
  cells: Cells,
  groupLabel: (group: string) => string,
  groupExtra: NonNullable<TableColumn["groupExtra"]>,
): ReadonlyArray<TableColumn> => [
  {
    id: "found",
    header: "On",
    cell: drawn(cells, ({ item, busy }) => {
      return html`<gw-switch
        label=${item.title}
        label-hidden
        .checked=${live(item.automation.enabled)}
        ?disabled=${busy === "switch"}
        @change=${(event: Event) =>
          cells.setEnabled(item.automation, checkedOf(event))}
      ></gw-switch>`;
    }),
  },
  {
    id: "name",
    header: "Automation",
    rowName: true,
    shrink: true,
    cell: drawn(cells, nameCell),
  },
  {
    id: "group",
    header: "Group",
    searchable: false,
    groupLabel: (value) => groupLabel(String(value ?? "")),
    groupExtra,
  },
  {
    id: "trigger",
    header: "Trigger",
    searchable: false,
    shrink: 2.5,
    foldInto: "name",
    cell: drawn(cells, triggerCell),
  },
  {
    id: "last",
    header: "Last run",
    searchable: false,
    cell: drawn(cells, ({ item }) => {
      return html`<span style=${line}
        >${item.at === undefined ? "Never" : ago(item.at, cells.now())}${outcomeChip(item)}</span
      >`;
    }),
  },
  {
    id: "next",
    header: "Next run",
    searchable: false,
    foldInto: "last",
    cell: drawn(cells, (entry) => {
      const { nextRun } = entry.item.automation;

      return html`<span
        title=${nextRun === undefined ? "" : DateTime.toDate(nextRun).toLocaleString()}
        >${
          nextRun === undefined
            ? "No next run"
            : coming(DateTime.toEpochMillis(nextRun), cells.now())
        }</span
      >`;
    }),
  },
];

const words = (row: TableRow, key: "states" | "kinds") =>
  String(row[key] ?? "").split(" ");

export const filtersOf = (
  items: ReadonlyArray<Item>,
  { labelOf, placeOf }: Order,
): ReadonlyArray<TableFilter> => [
  {
    id: "coordinator",
    label: "Coordinator",
    as: "select",
    allLabel: "Every coordinator",
    choices: [...new Set(items.map((item) => item.owner))]
      .toSorted(
        (a, b) =>
          placeOf(a) - placeOf(b) || labelOf(a).localeCompare(labelOf(b)),
      )
      .map((owner) => ({ value: owner, label: labelOf(owner) })),
  },
  {
    id: "state",
    label: "State",
    match: (row) => words(row, "states"),
    choices: states.map((value) => ({ value, label: stateLabel[value] })),
  },
  {
    id: "trigger-kind",
    label: "Trigger",
    match: (row) => words(row, "kinds"),
    choices: kinds.map((value) => ({ value, label: kindLabel[value] })),
  },
];

/** How many of a group's rows last failed. */
export const failingIn = (rows: ReadonlyArray<TableRow>) =>
  rows.filter((row) => words(row, "states").includes("failing")).length;
