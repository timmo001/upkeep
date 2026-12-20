/**
 * What the Automations list shows, as property tests: a filter's count is
 * what picking it would show, every shown row is in exactly one place of one
 * group, a grid has each stage on its machine, the arrow keys only ever land
 * on a stop and up and down undo each other along a plain list, and a run's
 * end becomes the automation's outcome, the latest of its ends.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { AutomationId, LogEntryId, RunId } from "@upkeep/api/ids";
import type { Entry } from "@upkeep/api/log/Schema";
import { DateTime } from "effect";
import {
  countsOf,
  filtered,
  groupsOf,
  type Filters,
  type Key,
  kinds,
  lastOf,
  moved,
  noFilters,
  outcomeOf,
  type Outcome,
  type Row,
  states,
  stopsOf,
} from "./list.ts";

const owners = ["pins", "general", "machines", "by-repo"] as const;
const machines = ["desktop", "laptop", "station"] as const;
const stageNames = ["clean", "gh", "tools", "repos"] as const;

const outcomes: ReadonlyArray<Outcome | undefined> = [
  undefined,
  "ok",
  "failed",
  "held",
  "cancelled",
];

const rowGen = gen.record({
  owner: gen.constantFrom(...owners),
  enabled: gen.bool(),
  imported: gen.bool(),
  parked: gen.bool(),
  kinds: gen.array(gen.constantFrom(...kinds), { maxLength: 3 }),
  outcome: gen.constantFrom(...outcomes),
  machine: gen.constantFrom(...machines),
  stage: gen.constantFrom(...stageNames),
  staged: gen.bool(),
  word: gen.constantFrom("alpha", "beta", "gamma"),
});

const rowsGen = gen
  .array(rowGen, { maxLength: 24 })
  .map((made): ReadonlyArray<Row> => {
    const seen = new Set<string>();

    return made.flatMap((each, at): ReadonlyArray<Row> => {
      const stage = each.staged
        ? { machine: each.machine, stage: each.stage }
        : undefined;

      const id =
        stage === undefined
          ? `${each.word}-${at}`
          : `machine-${stage.machine}-${stage.stage}`;

      if (seen.has(id)) return [];

      seen.add(id);

      return [
        {
          id,
          title: `${each.word} ${id}`,
          owner: each.owner,
          enabled: each.enabled,
          imported: each.imported,
          kinds: [...new Set(each.kinds)],
          outcome: each.outcome,
          at: each.outcome === undefined ? undefined : at,
          parked: each.parked,
          stage,
        },
      ];
    });
  });

const filtersGen = gen.record({
  query: gen.constantFrom("", "alpha", "beta machine", "zzz"),
  owner: gen.constantFrom(undefined, ...owners),
  states: gen.array(gen.constantFrom(...states), { maxLength: 3 }),
  kinds: gen.array(gen.constantFrom(...kinds), { maxLength: 2 }),
});

const labelOf = (owner: string) => owner;

propTest(
  "no filters shows every row",
  property(rowsGen, (rows) => {
    expect(filtered(rows, noFilters).length).toEqual(rows.length);
  }),
);

propTest(
  "a state's count is what choosing it would show",
  property(gen.tuple(rowsGen, filtersGen), ([rows, filters]) => {
    const counts = countsOf(rows, filters);

    for (const state of states) {
      const only: Filters = { ...filters, states: [state] };

      expect(counts.states[state]).toEqual(filtered(rows, only).length);
    }
  }),
);

propTest(
  "a trigger kind's count is what choosing it would show",
  property(gen.tuple(rowsGen, filtersGen), ([rows, filters]) => {
    const counts = countsOf(rows, filters);

    for (const kind of kinds)
      expect(counts.kinds[kind]).toEqual(
        filtered(rows, { ...filters, kinds: [kind] }).length,
      );
  }),
);

propTest(
  "a coordinator's count is what choosing it would show",
  property(gen.tuple(rowsGen, filtersGen), ([rows, filters]) => {
    const counts = countsOf(rows, filters);

    for (const owner of owners)
      expect(counts.owners[owner] ?? 0).toEqual(
        filtered(rows, { ...filters, owner }).length,
      );
  }),
);

propTest(
  "every shown row is in one place, in the group of its coordinator",
  property(gen.tuple(rowsGen, filtersGen), ([rows, filters]) => {
    const shown = filtered(rows, filters);
    const groups = groupsOf(shown, rows, labelOf);

    const placed = groups.flatMap((group) => [
      ...group.rows.map((row) => ({ owner: group.owner, id: row.id })),
      ...(group.grid?.stages.flatMap((stage) =>
        stage.cells.flatMap((cell) =>
          cell === undefined ? [] : [{ owner: group.owner, id: cell.id }],
        ),
      ) ?? []),
    ]);

    expect(placed.length).toEqual(shown.length);
    expect(new Set(placed.map((each) => each.id)).size).toEqual(shown.length);
    expect(groups.reduce((sum, group) => sum + group.count, 0)).toEqual(
      shown.length,
    );

    for (const each of placed)
      expect(rows.find((row) => row.id === each.id)?.owner).toEqual(each.owner);
  }),
);

propTest(
  "a grid has each stage on its machine, and the by-repository group is last",
  property(gen.tuple(rowsGen, filtersGen), ([rows, filters]) => {
    const groups = groupsOf(filtered(rows, filters), rows, labelOf);

    for (const group of groups)
      for (const stage of group.grid?.stages ?? [])
        stage.cells.forEach((cell, at) => {
          if (cell === undefined) return;

          expect(cell.stage?.stage).toEqual(stage.stage);
          expect(cell.stage?.machine).toEqual(group.grid?.machines[at]);
        });

    const at = groups.findIndex((group) => group.owner === "by-repo");

    if (at !== -1) expect(at).toEqual(groups.length - 1);
  }),
);

const keys: ReadonlyArray<Key> = [
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
];

propTest(
  "a key only ever lands on a stop, and folded groups have none",
  property(
    gen.tuple(
      rowsGen,
      gen.array(gen.constantFrom(...owners), { maxLength: 2 }),
      gen.constantFrom(...keys),
      gen.int({ min: 0, max: 30 }),
    ),
    ([rows, folded, key, pick]) => {
      const stops = stopsOf(groupsOf(rows, rows, labelOf), folded);
      const from = stops[pick % Math.max(stops.length, 1)]?.id;
      const to = moved(stops, from, key);

      if (to !== undefined) expect(stops.map((stop) => stop.id)).toContain(to);

      for (const stop of stops)
        expect(
          rows.find((row) => row.id === stop.id)?.owner,
        ).not.toBeUndefined();

      expect(
        stops.every((stop) => {
          const owner = rows.find((row) => row.id === stop.id)?.owner;

          return owner !== undefined && !new Set<string>(folded).has(owner);
        }),
      ).toEqual(true);
    },
  ),
);

propTest(
  "down then up along a plain list comes back",
  property(gen.tuple(rowsGen, gen.int({ min: 0, max: 30 })), ([made, pick]) => {
    const rows = made.map((row) => ({ ...row, stage: undefined }));
    const stops = stopsOf(groupsOf(rows, rows, labelOf), []);

    if (stops.length < 2) return;

    const at = pick % (stops.length - 1);
    const down = moved(stops, stops[at]?.id, "ArrowDown");

    expect(down).toEqual(stops[at + 1]?.id);
    expect(moved(stops, down, "ArrowUp")).toEqual(stops[at]?.id);
  }),
);

test("Home and End go to the first and the last stop", () => {
  const rows: ReadonlyArray<Row> = ["a", "b", "c"].map((id) => ({
    id,
    title: id,
    owner: "pins",
    enabled: true,
    imported: false,
    kinds: [],
    outcome: undefined,
    at: undefined,
    parked: false,
    stage: undefined,
  }));

  const stops = stopsOf(groupsOf(rows, rows, labelOf), []);

  expect(moved(stops, "b", "Home")).toEqual("a");
  expect(moved(stops, "b", "End")).toEqual("c");
  expect(moved(stops, undefined, "ArrowDown")).toEqual("a");
  expect(moved(stops, undefined, "ArrowUp")).toEqual("c");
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
