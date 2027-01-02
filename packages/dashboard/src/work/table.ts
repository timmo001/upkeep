/**
 * What the Work sheet hands its `gw-table`: the queue's rows as the table's
 * values, its columns, drawn into nodes the table keeps, and its quick filters.
 * The rows stay in the server's order, so no column sorts.
 */
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-table.ts";
import type {
  TableColumn,
  TableFilter,
  TableRow,
} from "@timmo001/groundwork-ui/gw-table.ts";
import type { CoordinatorId } from "@upkeep/api/ids";
import { groups, type Row } from "@upkeep/api/work/Queue";
import { DateTime } from "effect";
import { html, nothing } from "lit";
import { withMark } from "../shell/mark-element.ts";
import { type Marks, markFor } from "../shell/marks.ts";
import { phChatCircle } from "../icons.ts";
import { since } from "../live/support.ts";
import { cut, drawn, line, named } from "../shell/table.ts";
import {
  also,
  chipOf,
  groupLabel,
  onIt,
  quickFilters,
  reasonDetail,
  saidOf,
  searchText,
} from "./queue.ts";

export interface Cells {
  readonly entry: (row: TableRow) => Row | undefined;
  readonly now: () => number;
  readonly nameOf: (id: CoordinatorId) => string;
  readonly marks: () => Marks | undefined;
}

export const rowsOf = (
  rows: ReadonlyArray<Row>,
  nameOf: (id: CoordinatorId) => string,
): ReadonlyArray<TableRow> =>
  rows.map((row) => ({
    id: row.work.id,
    group: row.group,
    search: searchText(row, nameOf(row.work.coordinator)),
    coordinator: row.work.coordinator,
    title: row.work.title,
  }));

/** What's written about a row, under its title and in its detail. */
export const saidIcon = html`<svg
  viewBox="0 0 24 24"
  aria-hidden="true"
  style="flex:none;inline-size:1em;block-size:1em;fill:currentColor"
>
  <path d=${phChatCircle}></path>
</svg>`;

const quiet = "color:var(--gw-color-text-secondary)";

const titleCell = (cells: Cells) => (row: Row) => {
  const said = saidOf(row, cells.now(), cells.nameOf);

  return html`<span
    style="display:grid;min-width:0"
    data-row=${row.work.id}
    data-group=${row.group}
    data-title=${row.work.title}
    data-work=${row.work.id}
    data-coordinator=${row.work.coordinator}
    >${named(row.work.title)}${
      said === undefined
        ? nothing
        : html`<span
            style=${`${line};${quiet};opacity:${said.faded ? 0.6 : 1}`}
            data-said
            ?data-faded=${said.faded}
            >${saidIcon}<span style=${cut}
              >${said.lead}: “${said.text}”</span
            ></span
          >`
    }${
      row.threadDone === undefined
        ? nothing
        : html`<span style=${`${cut};${quiet}`} data-thread-done
            >Its Inbox thread is finished</span
          >`
    }</span
  >`;
};

const seesCell = (cells: Cells) => (row: Row) => {
  const chip = chipOf(row, cells.now());
  const [first] = row.reasons;
  const detail = first === undefined ? undefined : reasonDetail(first);

  const rest = [detail, also(row)]
    .filter((found) => found !== undefined)
    .join(" ");

  return html`<span style=${line}
    >${
      row.work.stale
        ? html`<gw-chip size="xs" tone="warning" style="flex:none" data-stale
            >Go back to it</gw-chip
          >`
        : nothing
    }<gw-chip size="xs" tone=${chip.tone} style="flex:none" data-sees
      >${chip.words}</gw-chip
    >${
      rest === ""
        ? nothing
        : html`<span
            style=${`${cut};${quiet};max-inline-size:18ch`}
            title=${rest}
            >${rest}</span
          >`
    }</span
  >`;
};

export const columnsOf = (
  cells: Cells,
  groupExtra: NonNullable<TableColumn["groupExtra"]>,
): ReadonlyArray<TableColumn> => [
  {
    id: "title",
    header: "Work",
    value: (row) => row["title"],
    // The title alone names the row on its menu, so search reads the rest from another column
    rowName: true,
    sortable: false,
    shrink: true,
    wide: true,
    cell: drawn(cells.entry, titleCell(cells)),
  },
  {
    id: "group",
    header: "Group",
    searchable: false,
    sortable: false,
    groupLabel: (value) =>
      groupLabel[groups.find((group) => group === value) ?? "queued"],
    groupExtra,
  },
  {
    id: "sees",
    header: "Upkeep sees",
    searchable: false,
    sortable: false,
    foldInto: "title",
    cell: drawn(cells.entry, seesCell(cells)),
  },
  {
    id: "on",
    header: "Coordinator · on it",
    value: (row) => row["search"],
    sortable: false,
    foldInto: "title",
    cell: drawn(cells.entry, (row: Row) => {
      const workers = onIt(row);

      return html`<span style=${quiet}
        >${withMark(
          markFor(
            cells.marks(),
            row.work.coordinator,
            cells.nameOf(row.work.coordinator),
          ),
          cells.nameOf(row.work.coordinator),
        )}${workers === "" ? "" : ` · ${workers}`}</span
      >`;
    }),
  },
  {
    id: "age",
    header: "Age",
    searchable: false,
    sortable: false,
    numeric: true,
    cell: drawn(
      cells.entry,
      (row: Row) =>
        html`<span
          style=${quiet}
          title=${`Since ${DateTime.toDate(row.since).toLocaleString()}. Created ${DateTime.toDate(row.work.createdAt).toLocaleString()}, changed ${DateTime.toDate(row.work.updatedAt).toLocaleString()}`}
          >${since(DateTime.toEpochMillis(row.since), cells.now())}</span
        >`,
    ),
  },
];

/** The coordinator with how many pieces each has, and the quick filters. */
export const filtersOf = (
  coordinators: ReadonlyArray<CoordinatorId>,
  nameOf: (id: CoordinatorId) => string,
  marks: Marks | undefined,
): ReadonlyArray<TableFilter> => [
  {
    id: "coordinator",
    label: "Coordinator",
    as: "select",
    allLabel: "Every coordinator",
    choices: coordinators.map((id) => ({
      value: id,
      label: nameOf(id),
      mark: markFor(marks, id, nameOf(id)),
    })),
  },
  {
    id: "group",
    label: "Group",
    choices: quickFilters,
  },
];
