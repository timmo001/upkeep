/**
 * The arrow keys along a list, as property tests: a key never leaves the rows,
 * down and up are one step and stop at the ends, home and end are the ends,
 * and with nowhere to start down lands on the first and up on the last.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { stepped } from "./stops.ts";

const rows = gen.tuple(
  gen.int({ min: 0, max: 9 }),
  gen.int({ min: 0, max: 11 }),
);

const idsOf = (count: number) =>
  Array.from({ length: count }, (_, at) => `r${at}`);

propTest(
  "a key lands on a row, one step from where it was, and stops at the ends",
  property(rows, ([count, at]) => {
    const stops = idsOf(count);
    const from = stops[at];
    const down = stepped(stops, from, "ArrowDown");
    const up = stepped(stops, from, "ArrowUp");

    if (count === 0) {
      expect([down, up]).toEqual([undefined, undefined]);

      return;
    }

    expect(stops.includes(down ?? "")).toBe(true);
    expect(stops.includes(up ?? "")).toBe(true);

    if (from === undefined) {
      expect([down, up]).toEqual([stops[0], stops.at(-1)]);

      return;
    }

    expect(down).toEqual(stops[Math.min(count - 1, at + 1)]);
    expect(up).toEqual(stops[Math.max(0, at - 1)]);
  }),
);

propTest(
  "home and end are the first and last row from anywhere",
  property(rows, ([count, at]) => {
    const stops = idsOf(count);

    expect(stepped(stops, stops[at], "Home")).toEqual(stops[0]);
    expect(stepped(stops, stops[at], "End")).toEqual(stops.at(-1));
  }),
);
