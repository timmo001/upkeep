/**
 * What the Automations list shows, a pure module: each automation as one row
 * (its trigger kinds, its last outcome from the run ends the Log holds and
 * the runs that end while the sheet is open, whether it is parked), the
 * filter bar's search, coordinator, state chips and trigger kinds with the
 * counts each would leave, the groups by coordinator, the one grid a
 * coordinator's `machine-<machine>-<stage>` automations make, and where an
 * arrow key goes from a row or a grid cell.
 */
import type { Automation, Trigger } from "@upkeep/api/automations/Schema";
import type { Entry } from "@upkeep/api/log/Schema";
import { Finished, type Park } from "@upkeep/api/runs/Schema";
import { DateTime, Option, Schema } from "effect";
import { endedOf } from "./trial.ts";

export type Result = Finished["result"];

/** What a run came to, in the list's words: a run that was stopped is neither done nor failed. */
export type Outcome = "ok" | "failed" | "held" | "cancelled";

export const outcomeOf = (result: Result): Outcome => {
  switch (result) {
    case "nothing":
    case "done":
      return "ok";
    case "held":
      return "held";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "cancelled";
  }
};

export type Kind = "schedule" | "event" | "hand";

export const kinds: ReadonlyArray<Kind> = ["schedule", "event", "hand"];

export type State = "on" | "off" | "imported" | "failing" | "parked";

export const states: ReadonlyArray<State> = [
  "on",
  "off",
  "imported",
  "failing",
  "parked",
];

const kindOfTrigger: Record<Trigger["_tag"], Kind> = {
  Schedule: "schedule",
  GitHub: "event",
  Upkeep: "event",
  ByHand: "hand",
};

/** The trigger kinds an automation has, each once, in the filter's order. */
export const kindsOf = (automation: Automation): ReadonlyArray<Kind> => {
  const found = new Set(
    automation.definition.triggers.map(
      (trigger) => kindOfTrigger[trigger._tag],
    ),
  );

  return kinds.filter((kind) => found.has(kind));
};

export interface Last {
  readonly outcome: Outcome;
  /** When it ended, in milliseconds. */
  readonly at: number;
}

const decodeResult = Schema.decodeUnknownOption(Finished.fields.result);

/** Each automation's latest run end in a page of the Log, newest first: the first one seen for it. */
export const lastOf = (entries: ReadonlyArray<Entry>) => {
  const found: Record<string, Last> = {};

  for (const entry of entries) {
    if (entry.automation === undefined || found[entry.automation] !== undefined)
      continue;

    const ended = endedOf(entry);
    const result = ended && decodeResult(ended.result);

    if (result !== undefined && Option.isSome(result))
      found[entry.automation] = {
        outcome: outcomeOf(result.value),
        at: DateTime.toEpochMillis(entry.at),
      };
  }

  return found;
};

/** The machine and stage an automation named `machine-<machine>-<stage>` belongs to, when it runs on that machine. */
export interface Stage {
  readonly machine: string;
  readonly stage: string;
}

export const stageOf = (automation: Automation): Stage | undefined => {
  const { id, machine } = automation.definition;

  if (machine === undefined) return undefined;

  const prefix = `machine-${machine}-`;
  const stage = id.startsWith(prefix) ? id.slice(prefix.length) : "";

  return stage === "" ? undefined : { machine, stage };
};

/** What the list needs of an automation, apart from the automation itself. */
export interface Row {
  readonly id: string;
  readonly title: string;
  readonly owner: string;
  readonly enabled: boolean;
  readonly imported: boolean;
  readonly kinds: ReadonlyArray<Kind>;
  readonly outcome: Outcome | undefined;
  /** When it last ran, in milliseconds. */
  readonly at: number | undefined;
  readonly parked: boolean;
  readonly stage: Stage | undefined;
}

export interface Item extends Row {
  readonly automation: Automation;
}

export const itemOf = (
  automation: Automation,
  last: Last | undefined,
  parks: ReadonlyArray<Park>,
): Item => {
  const { id, title, coordinator, source } = automation.definition;

  const ran = [
    automation.lastRun === undefined
      ? undefined
      : DateTime.toEpochMillis(automation.lastRun),
    last?.at,
  ].filter((at) => at !== undefined);

  return {
    automation,
    id,
    title,
    owner: coordinator,
    enabled: automation.enabled,
    imported: source !== undefined,
    kinds: kindsOf(automation),
    outcome: last?.outcome,
    at: ran.length === 0 ? undefined : Math.max(...ran),
    parked: parks.some((park) => park.automation === id),
    stage: stageOf(automation),
  };
};

export const statesOf = (row: Row): ReadonlyArray<State> =>
  states.filter((state) => {
    switch (state) {
      case "on":
        return row.enabled;
      case "off":
        return !row.enabled;
      case "imported":
        return row.imported;
      case "failing":
        return row.outcome === "failed";
      case "parked":
        return row.parked;
    }
  });

export interface Filters {
  readonly query: string;
  /** One coordinator's automations, or all. */
  readonly owner: string | undefined;
  /** Any of these states; none means all. */
  readonly states: ReadonlyArray<State>;
  /** Any of these trigger kinds; none means all. */
  readonly kinds: ReadonlyArray<Kind>;
}

export const noFilters: Filters = {
  query: "",
  owner: undefined,
  states: [],
  kinds: [],
};

type Facet = "owner" | "states" | "kinds";

/** Whether a row passes the filters, leaving one facet out when counting what it would add. */
const passes = (row: Row, filters: Filters, except?: Facet) => {
  const words = filters.query.toLowerCase().split(/\s+/).filter(Boolean);
  const text = `${row.title} ${row.id}`.toLowerCase();

  return (
    words.every((word) => text.includes(word)) &&
    (except === "owner" ||
      filters.owner === undefined ||
      row.owner === filters.owner) &&
    (except === "states" ||
      filters.states.length === 0 ||
      statesOf(row).some((state) => filters.states.includes(state))) &&
    (except === "kinds" ||
      filters.kinds.length === 0 ||
      row.kinds.some((kind) => filters.kinds.includes(kind)))
  );
};

export const filtered = <T extends Row>(
  rows: ReadonlyArray<T>,
  filters: Filters,
) => rows.filter((row) => passes(row, filters));

export interface Counts {
  readonly owners: Readonly<Record<string, number>>;
  readonly states: Readonly<Record<State, number>>;
  readonly kinds: Readonly<Record<Kind, number>>;
}

/** How many each option would show given the rest of the filters. */
export const countsOf = (
  rows: ReadonlyArray<Row>,
  filters: Filters,
): Counts => {
  const owners: Record<string, number> = {};

  for (const row of rows)
    if (passes(row, filters, "owner"))
      owners[row.owner] = (owners[row.owner] ?? 0) + 1;

  const ofStates = rows.filter((row) => passes(row, filters, "states"));
  const ofKinds = rows.filter((row) => passes(row, filters, "kinds"));

  return {
    owners,
    states: {
      on: ofStates.filter((row) => statesOf(row).includes("on")).length,
      off: ofStates.filter((row) => statesOf(row).includes("off")).length,
      imported: ofStates.filter((row) => row.imported).length,
      failing: ofStates.filter((row) => statesOf(row).includes("failing"))
        .length,
      parked: ofStates.filter((row) => row.parked).length,
    },
    kinds: {
      schedule: ofKinds.filter((row) => row.kinds.includes("schedule")).length,
      event: ofKinds.filter((row) => row.kinds.includes("event")).length,
      hand: ofKinds.filter((row) => row.kinds.includes("hand")).length,
    },
  };
};

export interface Grid<T extends Row> {
  /** The columns: every machine the coordinator has stages on, shown or not, so they hold still while filtering. */
  readonly machines: ReadonlyArray<string>;
  readonly stages: ReadonlyArray<{
    readonly stage: string;
    readonly cells: ReadonlyArray<T | undefined>;
  }>;
}

export interface Group<T extends Row> {
  readonly owner: string;
  readonly label: string;
  readonly count: number;
  /** The rows that stand alone, by title. */
  readonly rows: ReadonlyArray<T>;
  readonly grid: Grid<T> | undefined;
}

const byText = (a: string, b: string) => a.localeCompare(b);

/**
 * The shown rows by coordinator, in the order of their names with the
 * repository-routed ones last. A coordinator with two or more
 * `machine-<machine>-<stage>` automations (counted among all, so the layout
 * doesn't change as filters narrow) draws them as one grid: a row for each
 * stage, a column for each machine.
 */
export const groupsOf = <T extends Row>(
  shown: ReadonlyArray<T>,
  all: ReadonlyArray<T>,
  labelOf: (owner: string) => string,
  /** Where an owner goes before names are compared, lowest first. */
  placeOf: (owner: string) => number = () => 0,
): ReadonlyArray<Group<T>> => {
  const owners = [...new Set(shown.map((row) => row.owner))].toSorted(
    (a, b) =>
      Number(a === "by-repo") - Number(b === "by-repo") ||
      placeOf(a) - placeOf(b) ||
      byText(labelOf(a), labelOf(b)),
  );

  return owners.map((owner): Group<T> => {
    const own = shown.filter((row) => row.owner === owner);

    const machines = [
      ...new Set(
        all.flatMap((row) =>
          row.owner === owner && row.stage !== undefined
            ? [row.stage.machine]
            : [],
        ),
      ),
    ].toSorted(byText);

    const gridded =
      all.filter((row) => row.owner === owner && row.stage !== undefined)
        .length >= 2;

    const staged = gridded ? own.filter((row) => row.stage !== undefined) : [];

    const stages = [
      ...new Set(staged.flatMap((row) => (row.stage ? [row.stage.stage] : []))),
    ].toSorted(byText);

    return {
      owner,
      label: labelOf(owner),
      count: own.length,
      rows: own
        .filter((row) => !gridded || row.stage === undefined)
        .toSorted((a, b) => byText(a.title, b.title)),
      grid: gridded
        ? {
            machines,
            stages: stages.map((stage) => ({
              stage,
              cells: machines.map((machine) =>
                staged.find(
                  (row) =>
                    row.stage?.stage === stage && row.stage.machine === machine,
                ),
              ),
            })),
          }
        : undefined,
    };
  });
};

/** A place the keys reach: a row, or a cell of a coordinator's grid. */
export interface Stop {
  readonly id: string;
  /** The coordinator whose grid it is in, for a cell. */
  readonly grid: string | undefined;
  readonly row: number;
  readonly col: number;
}

/** Every stop in the order they're drawn, leaving out the groups that are folded. */
export const stopsOf = <T extends Row>(
  groups: ReadonlyArray<Group<T>>,
  folded: ReadonlyArray<string>,
): ReadonlyArray<Stop> =>
  groups
    .filter((group) => !folded.includes(group.owner))
    .flatMap((group) => [
      ...group.rows.map((row): Stop => ({
        id: row.id,
        grid: undefined,
        row: -1,
        col: -1,
      })),
      ...(group.grid?.stages.flatMap((stage, row) =>
        stage.cells.flatMap((cell, col) =>
          cell === undefined
            ? []
            : [{ id: cell.id, grid: group.owner, row, col }],
        ),
      ) ?? []),
    ]);

export type Key =
  "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight" | "Home" | "End";

/** The nearest cell of a grid's row to a column. */
const nearest = (
  stops: ReadonlyArray<Stop>,
  grid: string,
  row: number,
  col: number,
) =>
  stops
    .filter((stop) => stop.grid === grid && stop.row === row)
    .toSorted((a, b) => Math.abs(a.col - col) - Math.abs(b.col - col))[0];

/** A stop a key lands on from outside a grid: its row is entered at its first cell. */
const entered = (stops: ReadonlyArray<Stop>, stop: Stop | undefined) =>
  stop?.grid === undefined
    ? stop
    : stops
        .filter((each) => each.grid === stop.grid && each.row === stop.row)
        .toSorted((a, b) => a.col - b.col)[0];

/**
 * Where a key takes the focus from a stop: up and down along a grid's column
 * and then out of it, left and right along a grid's row, home and end to the
 * first and last. Nowhere (`undefined`) when there's nowhere to go; with no
 * stop to start from, down and home land on the first and the rest on the last.
 */
export const moved = (
  stops: ReadonlyArray<Stop>,
  from: string | undefined,
  key: Key,
): string | undefined => {
  const at = stops.findIndex((stop) => stop.id === from);
  const here = stops[at];

  if (key === "Home") return stops[0]?.id;

  if (key === "End") return stops.at(-1)?.id;

  if (here === undefined)
    return (key === "ArrowDown" ? stops[0] : stops.at(-1))?.id;

  switch (key) {
    case "ArrowLeft":
    case "ArrowRight": {
      const step = key === "ArrowLeft" ? -1 : 1;

      return stops
        .filter(
          (stop) =>
            here.grid !== undefined &&
            stop.grid === here.grid &&
            stop.row === here.row &&
            Math.sign(stop.col - here.col) === step,
        )
        .toSorted((a, b) => step * (a.col - b.col))[0]?.id;
    }

    case "ArrowDown": {
      const below =
        here.grid === undefined
          ? undefined
          : nearest(stops, here.grid, here.row + 1, here.col);

      if (below !== undefined) return below.id;

      const last =
        here.grid === undefined
          ? at
          : stops.findLastIndex((stop) => stop.grid === here.grid);

      return entered(stops, stops[last + 1])?.id;
    }

    case "ArrowUp": {
      const above =
        here.grid === undefined
          ? undefined
          : nearest(stops, here.grid, here.row - 1, here.col);

      if (above !== undefined) return above.id;

      const first =
        here.grid === undefined
          ? at
          : stops.findIndex((stop) => stop.grid === here.grid);

      return first === 0 ? undefined : entered(stops, stops[first - 1])?.id;
    }
  }
};
