import { expect, test } from "bun:test";
import { defaultLoadLimits } from "@upkeep/api/infra/Schema";
import type { MachineLoad } from "@upkeep/api/machines/Schema";
import { DateTime } from "effect";
import { judge, type Verdict } from "./load.ts";

/** A reading in percent of memory and swap, with the 5 minute load on 10 threads. */
const reading = (memory: number, swap: number, load = 1): MachineLoad => ({
  at: DateTime.makeUnsafe(0),
  memory: { used: memory, total: 100 },
  swap: { used: swap, total: 100 },
  loadAverage: load,
  threads: 10,
});

/** The verdicts after each reading, taken at the given seconds. */
const judged = (readings: ReadonlyArray<readonly [number, MachineLoad]>) => {
  let before: Verdict | undefined;

  return readings.map(([seconds, each]) => {
    before = judge(before, each, seconds * 1000, defaultLoadLimits);

    return [before.state, before.cause];
  });
};

test("a machine is full as soon as memory, swap or the load passes its limit", () => {
  const first = (each: MachineLoad) => judged([[0, each]])[0];

  expect(first(reading(75, 55, 14.9))).toEqual(["calm", undefined]);
  expect(first(reading(76, 0))).toEqual(["full", "memory"]);
  expect(first(reading(10, 56))).toEqual(["full", "swap"]);
  expect(first(reading(10, 0, 15))).toEqual(["full", "processor"]);
});

test("each stressed limit holds for 60 seconds before it counts", () => {
  for (const [each, cause] of [
    [reading(86, 76), "memory"],
    [reading(92, 0), "memory"],
    [reading(10, 90), "swap"],
  ] as const)
    expect(
      judged([
        [0, each],
        [45, each],
        [60, each],
      ]).at(-2),
    ).toEqual(["full", cause]);

  expect(
    judged([
      [0, reading(92, 0)],
      [60, reading(92, 0)],
    ]).at(-1),
  ).toEqual(["stressed", "memory"]);

  // A dip starts the 60 seconds again
  expect(
    judged([
      [0, reading(92, 0)],
      [30, reading(80, 0)],
      [60, reading(92, 0)],
    ]).at(-1),
  ).toEqual(["full", "memory"]);

  // Both memory and swap under their pair and neither nearly full
  expect(
    judged([
      [0, reading(85, 89)],
      [60, reading(91, 75)],
    ]).at(-1),
  ).toEqual(["full", "memory"]);
});

test("a busy processor alone is never stressed", () => {
  expect(
    judged([
      [0, reading(10, 0, 100)],
      [600, reading(10, 0, 100)],
    ]).at(-1),
  ).toEqual(["full", "processor"]);
});

test("full and stressed clear only after 60 seconds well under", () => {
  const calm = reading(69, 44, 10.9);

  for (const high of [reading(92, 0), reading(80, 0)]) {
    const states = judged([
      [0, high],
      [60, high],
      [75, calm],
      // Under full but not under the lower limit, so it starts again
      [90, reading(72, 0)],
      [105, calm],
      [150, calm],
      [165, calm],
    ]).map(([state]) => state);

    const held = high.memory.used === 92 ? "stressed" : "full";

    expect(states.slice(1)).toEqual([held, held, held, held, held, "calm"]);
  }
});
