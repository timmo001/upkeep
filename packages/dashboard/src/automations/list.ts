/**
 * What the Automations table shows, a pure module: each automation as one row
 * (its trigger kinds, its last outcome from the run ends the Log holds and
 * the runs that end while the sheet is open, whether it is parked), the group
 * each is in (its coordinator's, or its machine's for one named
 * `machine-<machine>-<stage>`), their order, and which groups are folded.
 */
import type { TableRow } from "@timmo001/groundwork-ui/gw-table.ts";
import type { Automation, Trigger } from "@upkeep/api/automations/Schema";
import type { Entry } from "@upkeep/api/log/Schema";
import { Finished, type Park } from "@upkeep/api/runs/Schema";
import { DateTime, Option, Schema } from "effect";
import { shortTriggerWords } from "./schedule.ts";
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

/** What the filter bar keeps picked: the search, and the choices of each set. */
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

/** The filters as the table says they are now, their choices in the sets' order. */
export const filtersFrom = (
  query: string,
  picked: Readonly<Record<string, ReadonlyArray<string>>>,
): Filters => ({
  query,
  owner: picked["coordinator"]?.[0],
  states: states.filter((state) => picked["state"]?.includes(state)),
  kinds: kinds.filter((kind) => picked["trigger-kind"]?.includes(kind)),
});

/** Whether anything narrows the list, so every group with a match is open. */
export const filtering = (filters: Filters) =>
  filters.query.trim() !== "" ||
  filters.owner !== undefined ||
  filters.states.length > 0 ||
  filters.kinds.length > 0;

const machinePrefix = "machine:";

/** The group a row is in: its machine's for a stage, else its coordinator's. */
export const groupOf = (row: Row) =>
  row.stage === undefined ? row.owner : `${machinePrefix}${row.stage.machine}`;

/** The machine of a machine's group. */
export const machineOf = (group: string) =>
  group.startsWith(machinePrefix)
    ? group.slice(machinePrefix.length)
    : undefined;

/** Whether a group is folded until someone opens it: the machines'. */
const foldedAtStart = (group: string) => machineOf(group) !== undefined;

/**
 * Turns the groups someone folded or opened, away from how they start, into
 * the ones folded now, and back again: it is its own inverse.
 */
export const flipped = (
  chosen: ReadonlyArray<string>,
  groups: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const start = new Set(groups.filter(foldedAtStart));

  return [
    ...chosen.filter((group) => !start.has(group)),
    ...[...start].filter((group) => !chosen.includes(group)),
  ];
};

/** "stage-name" as "Stage name". */
const stageWords = (stage: string) => {
  const words = stage.replaceAll("-", " ");

  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** What a row is called in the list: a machine's by its job, as its group says the machine. */
export const nameOf = (row: Row) =>
  row.stage === undefined ? row.title : stageWords(row.stage.stage);

/** What a row's cells draw from. */
export interface RowEntry {
  readonly item: Item;
  readonly busy: string | undefined;
}

/**
 * The table's rows in their order, and what each one's cells draw from: one
 * for each automation, so what the table counts is the automations.
 */
export const rowsOf = (
  items: ReadonlyArray<Item>,
  busy: (id: string) => string | undefined,
  machineLabel: (machine: string) => string,
) => {
  const entries = new Map<string, RowEntry>();

  const rows = items.map((item): TableRow => {
    const { definition, nextRun, enabled } = item.automation;
    const machine = item.stage?.machine;

    entries.set(item.id, { item, busy: busy(item.id) });

    return {
      id: item.id,
      name: nameOf(item),
      group: groupOf(item),
      coordinator: item.owner,
      states: statesOf(item).join(" "),
      kinds: item.kinds.join(" "),
      // What sorts by On, and what the search finds apart from the name shown:
      // the id, the title and the machine's name. Each column has one value for
      // both, so the order is kept by characters nothing is typed with
      found: `${enabled ? "\u0001" : "\u0002"}${item.id} ${item.title} ${machine === undefined ? "" : machineLabel(machine)}`,
      trigger: shortTriggerWords(definition.triggers),
      last: item.at ?? 0,
      next:
        nextRun === undefined
          ? Number.MAX_SAFE_INTEGER
          : DateTime.toEpochMillis(nextRun),
    };
  });

  return { rows, entries };
};

export interface Order {
  readonly labelOf: (owner: string) => string;
  /** Where an owner goes before names are compared, lowest first. */
  readonly placeOf: (owner: string) => number;
  /** The machines' ids in the order the server lists them. */
  readonly machines: ReadonlyArray<string>;
}

/**
 * The rows as the table takes them, which makes its groups' order: the
 * coordinators by their place and name with the repository-routed ones last,
 * then each machine's, and by name inside a group.
 */
export const ordered = <T extends Row>(
  rows: ReadonlyArray<T>,
  { labelOf, placeOf, machines }: Order,
): ReadonlyArray<T> => {
  const machinePlace = (machine: string) => {
    const at = machines.indexOf(machine);

    return at === -1 ? machines.length : at;
  };

  const byGroup = (a: T, b: T) => {
    const first = a.stage?.machine;
    const second = b.stage?.machine;

    if (first !== undefined && second !== undefined)
      return (
        machinePlace(first) - machinePlace(second) ||
        first.localeCompare(second)
      );

    if (first !== undefined || second !== undefined)
      return first === undefined ? -1 : 1;

    return (
      Number(a.owner === "by-repo") - Number(b.owner === "by-repo") ||
      placeOf(a.owner) - placeOf(b.owner) ||
      labelOf(a.owner).localeCompare(labelOf(b.owner)) ||
      a.owner.localeCompare(b.owner)
    );
  };

  return rows.toSorted(
    (a, b) => byGroup(a, b) || nameOf(a).localeCompare(nameOf(b)),
  );
};
