/**
 * What the Automations table shows, as property tests: rows come in an order
 * that keeps each group together, coordinators before machines and the
 * repository-routed ones last among them; the machines' groups start folded
 * and keeping what someone chose is its own inverse; and a run's end becomes
 * the automation's outcome, the latest of its ends.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { AutomationId, LogEntryId, RunId } from "@upkeep/api/ids";
import type { Entry } from "@upkeep/api/log/Schema";
import { DateTime } from "effect";
import {
  filtering,
  flipped,
  groupOf,
  lastOf,
  machineOf,
  noFilters,
  ordered,
  outcomeOf,
  parksGroup,
  type Row,
} from "./list.ts";

const owners = ["pins", "general", "machines", "by-repo"] as const;
const machines = ["desktop", "laptop", "station"] as const;
const stageNames = ["clean", "gh", "tools", "repos"] as const;

const rowsGen = gen
  .array(
    gen.record({
      owner: gen.constantFrom(...owners),
      machine: gen.constantFrom(...machines),
      stage: gen.constantFrom(...stageNames),
      staged: gen.bool(),
    }),
    { maxLength: 24 },
  )
  .map((made): ReadonlyArray<Row> =>
    made.map((each, at): Row => ({
      id: `row-${at}`,
      title: `row ${at}`,
      owner: each.owner,
      enabled: true,
      imported: false,
      kinds: [],
      outcome: undefined,
      at: undefined,
      parked: false,
      stage: each.staged
        ? { machine: each.machine, stage: each.stage }
        : undefined,
    })),
  );

const order = {
  labelOf: (owner: string) => owner,
  placeOf: (owner: string) => (owner === "machines" ? 0 : 1),
  machines: ["station", "laptop"],
};

/** The groups in the order they start, each as often as it starts again. */
const runsOfGroups = (rows: ReadonlyArray<Row>) =>
  rows.flatMap((row, at) => {
    const before = rows[at - 1];

    return before !== undefined && groupOf(before) === groupOf(row)
      ? []
      : [groupOf(row)];
  });

propTest(
  "ordering keeps every row and each group together",
  property(rowsGen, (rows) => {
    const sorted = ordered(rows, order);

    expect(sorted.map((row) => row.id).toSorted()).toEqual(
      rows.map((row) => row.id).toSorted(),
    );

    const groups = runsOfGroups(sorted);

    expect(new Set(groups).size).toEqual(groups.length);
  }),
);

propTest(
  "the machines' groups come last, in the machines' order, after by repository",
  property(rowsGen, (rows) => {
    const groups = runsOfGroups(ordered(rows, order));
    const first = groups.findIndex((group) => machineOf(group) !== undefined);
    const coordinators = first === -1 ? groups : groups.slice(0, first);
    const found = first === -1 ? [] : groups.slice(first).map(machineOf);

    expect(found).toEqual(
      ["station", "laptop", "desktop"].filter((machine) =>
        found.includes(machine),
      ),
    );

    const byRepo = coordinators.indexOf("by-repo");

    if (byRepo !== -1) expect(byRepo).toEqual(coordinators.length - 1);
  }),
);

const groupsGen = gen
  .array(gen.constantFrom("pins", "general", "machine:station", parksGroup), {
    maxLength: 6,
  })
  .map((groups) => [...new Set(groups)]);

propTest(
  "keeping what someone folded and opened comes back the same",
  property(gen.tuple(groupsGen, groupsGen), ([chosen, groups]) => {
    expect(flipped(flipped(chosen, groups), groups).toSorted()).toEqual(
      chosen.toSorted(),
    );
  }),
);

test("the machines' groups and the parked repositories start folded", () => {
  expect(flipped([], ["pins", "machine:station", parksGroup])).toEqual([
    "machine:station",
    parksGroup,
  ]);
});

test("any choice or words filter the list", () => {
  expect(filtering(noFilters)).toEqual(false);
  expect(filtering({ ...noFilters, query: " " })).toEqual(false);
  expect(filtering({ ...noFilters, query: "a" })).toEqual(true);
  expect(filtering({ ...noFilters, owner: "pins" })).toEqual(true);
  expect(filtering({ ...noFilters, states: ["on"] })).toEqual(true);
  expect(filtering({ ...noFilters, kinds: ["hand"] })).toEqual(true);
});

const ended = (
  automation: string | undefined,
  result: string,
  at: number,
): Entry => ({
  id: LogEntryId.make(`log_${at}`),
  at: DateTime.makeUnsafe(at),
  kind: "run",
  text: "Demo done",
  notable: true,
  level: "info",
  run: RunId.make(`run_${at}`),
  data: { result, agent: false, steps: 1, outputs: [] },
  ...(automation !== undefined && {
    automation: AutomationId.make(automation),
  }),
});

test("an automation's outcome is its latest run end, newest first", () => {
  const found = lastOf([
    ended("pins", "failed", 30),
    ended("pins", "done", 20),
    ended("bugbot", "held", 10),
    ended("quiet", "weird", 5),
    ended(undefined, "done", 4),
  ]);

  expect(found["pins"]).toEqual({ outcome: "failed", at: 30 });
  expect(found["bugbot"]).toEqual({ outcome: "held", at: 10 });
  expect(found["quiet"]).toBeUndefined();
  expect(Object.keys(found).length).toEqual(2);
});

test("every result is a word of the list", () => {
  expect(outcomeOf("nothing")).toEqual("ok");
  expect(outcomeOf("done")).toEqual("ok");
  expect(outcomeOf("held")).toEqual("held");
  expect(outcomeOf("failed")).toEqual("failed");
  expect(outcomeOf("cancelled")).toEqual("cancelled");
  expect(outcomeOf("interrupted")).toEqual("cancelled");
});
