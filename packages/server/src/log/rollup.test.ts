/**
 * The roll-up rule as properties: every non-notable entry of a finished day
 * lands in exactly one row, so the counts add up to the entries, and a day
 * rolled up, pruned and rolled up again comes back the same.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { EntryKind } from "@upkeep/api/log/Schema";
import { Service } from "@upkeep/api/log/Service";
import { expect } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { type Group, summarise } from "./rollup.ts";
import { layer, newEntry } from "./testing.ts";

const kinds = EntryKind.literals;
const coordinators = ["general", "upkeep"] as const;
const automations = ["ci", "labels", "deps"] as const;

const optionally = <A>(values: readonly [A, ...Array<A>]) =>
  gen.option(gen.constantFrom(...values), { nil: undefined });

const total = (counts: Readonly<Record<string, number>>) =>
  Object.values(counts).reduce((sum, count) => sum + count, 0);

propTest(
  "summarise puts every entry in one row, largest first",
  property(
    gen.array(
      gen.record({
        coordinator: optionally(coordinators),
        kind: gen.constantFrom(...kinds),
        automation: optionally(automations),
        count: gen.int({ min: 1, max: 5 }),
      }),
      { maxLength: 12 },
    ),
    (groups: Group[], cx) => {
      const rows = summarise(groups);

      cx.collect(rows.length === 0 ? "empty" : "rows");

      expect(rows.reduce((sum, row) => sum + total(row.counts), 0)).toBe(
        groups.reduce((sum, group) => sum + group.count, 0),
      );
      expect(new Set(rows.map((row) => row.coordinator)).size).toBe(
        rows.length,
      );
      expect(rows.length).toBe(
        new Set(groups.map((group) => group.coordinator)).size,
      );

      for (const row of rows) {
        const counts = Object.values(row.counts);
        const leading = Number(row.text.split(" ")[0]);

        expect(leading).toBe(Math.max(...counts));
        expect(row.text.split(", ")).toHaveLength(counts.length);
      }
    },
  ),
);

propTest(
  "a finished day rolls up to its entries, and rolling up again after a prune changes nothing",
  // Each run builds a fresh store and baseline, so fewer runs keep it fast on CI's small runners.
  { maxRuns: 30, timeout: 20_000 },
  property(
    gen.array(
      gen.record({
        coordinator: optionally(coordinators),
        kind: gen.constantFrom(...kinds),
        automation: optionally(automations),
      }),
      { maxLength: 12 },
    ),
    async (entries, cx) => {
      cx.collect(entries.length === 0 ? "empty" : "entries");

      const { first, second, left, kept } = await Effect.runPromise(
        Effect.gen(function* () {
          const log = yield* Service;

          yield* TestClock.setTime(Date.parse("2026-03-10T12:00:00Z"));

          for (const each of entries) {
            yield* log.append(
              newEntry({
                kind: each.kind,
                text: "entry",
                notable: false,
                level: "info",
                coordinator: each.coordinator,
                automation: each.automation,
              }),
            );
          }

          yield* TestClock.adjust("1 day");

          const first = yield* log.rollUp({ day: "2026-03-10" });

          yield* TestClock.adjust("8 days");

          yield* log.prune();

          const second = yield* log.rollUp({ day: "2026-03-10" });
          const left = (yield* log.read({ limit: 200 })).entries.length;
          const kept = (yield* log.day({ day: "2026-03-10" })).rollups;

          return { first, second, left, kept };
        }).pipe(Effect.provide(layer()), Effect.scoped),
      );

      expect(first.reduce((sum, row) => sum + total(row.counts), 0)).toBe(
        entries.length,
      );
      expect(second).toEqual(first);
      expect(kept).toEqual(first);
      expect(left).toBe(0);
    },
  ),
);
