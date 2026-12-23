import { expect, test } from "bun:test";
import { defaultLoadLimits } from "@upkeep/api/infra/Schema";
import type { MachineLoad } from "@upkeep/api/machines/Schema";
import { DateTime } from "effect";
import {
  holdOf,
  judge,
  silentAfter,
  staleAfter,
  type Verdict,
} from "./load.ts";

/** A reading in percent of memory and swap, with the 5 minute load on 10 threads. */
const reading = (memory: number, swap: number, load = 1): MachineLoad => ({
  at: DateTime.makeUnsafe(0),
  memory: { used: memory, total: 100 },
  swap: { used: swap, total: 100 },
  loadAverage: load,
  threads: 10,
});

/** The verdicts after each reading, taken at the given seconds. */
const verdicts = (
  readings: ReadonlyArray<readonly [number, MachineLoad]>,
  limits = defaultLoadLimits,
) => {
  let before: Verdict | undefined;

  return readings.map(([seconds, each]) => {
    before = judge(before, each, seconds * 1000, limits);

    return before;
  });
};

const judged = (
  readings: ReadonlyArray<readonly [number, MachineLoad]>,
  limits = defaultLoadLimits,
) => verdicts(readings, limits).map(({ state, cause }) => [state, cause]);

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

test("a busy limit of 100 never makes a machine busy, and it still gets stressed", () => {
  const never = {
    full: { memory: 100, swap: 100 },
    stressed: defaultLoadLimits.stressed,
    loadMultiple: defaultLoadLimits.loadMultiple,
  };

  for (const [each, cause] of [
    [reading(100, 0), "memory"],
    [reading(10, 100), "swap"],
  ] as const)
    expect(
      judged(
        [
          [0, each],
          [45, each],
          [60, each],
        ],
        never,
      ),
    ).toEqual([
      ["calm", undefined],
      ["calm", undefined],
      ["stressed", cause],
    ]);

  // Busy by the processor clears while memory is still short of its minute
  expect(
    judged(
      [
        [0, reading(10, 0, 15)],
        [15, reading(10, 0)],
        [60, reading(93, 0)],
        [75, reading(93, 0)],
        [120, reading(93, 0)],
      ],
      never,
    ).slice(-2),
  ).toEqual([
    ["calm", undefined],
    ["stressed", "memory"],
  ]);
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

  const states = judged([
    [0, reading(80, 0)],
    [60, reading(80, 0)],
    [75, calm],
    // Under full but not under the lower limit, so it starts again
    [90, reading(72, 0)],
    [105, calm],
    [150, calm],
    [165, calm],
  ]).map(([state]) => state);

  expect(states).toEqual([
    "full",
    "full",
    "full",
    "full",
    "full",
    "full",
    "calm",
  ]);

  // A stressed machine that's calm enough for the whole 60 seconds skips full
  expect(
    judged([
      [0, reading(92, 0)],
      [60, reading(92, 0)],
      [75, calm],
      [135, calm],
    ]).at(-1),
  ).toEqual(["calm", undefined]);
});

test("stressed becomes full once no stressed limit has been met for 60 seconds", () => {
  const short = reading(92, 0);
  const eased = reading(72, 0);

  const after = verdicts([
    [0, short],
    [60, short],
    [75, eased],
    // Short again, so the 60 seconds start again
    [120, short],
    [135, eased],
    [180, eased],
    [195, eased],
  ]);

  expect(after.slice(2).map(({ state }) => state)).toEqual([
    "stressed",
    "stressed",
    "stressed",
    "stressed",
    "full",
  ]);
  expect(after.at(-1)).toMatchObject({ since: 195_000, cause: "memory" });
});

test("a machine in use is full at the lower limits, and calms down under those", () => {
  const used = (memory: number, load = 1) =>
    Object.assign({}, reading(memory, 0, load), { inUse: true });

  expect(judged([[0, used(66)]])).toEqual([["full", "memory"]]);
  expect(judged([[0, used(10, 8)]])).toEqual([["full", "processor"]]);
  expect(judged([[0, reading(66, 0, 8)]])).toEqual([["calm", undefined]]);

  // 61% is within 5 points of 65, so it stays; 59% clears after 60 seconds
  expect(
    judged([
      [0, used(66)],
      [15, used(61)],
      [90, used(61)],
      [105, used(59)],
      [165, used(59)],
    ]).map(([state]) => state),
  ).toEqual(["full", "full", "full", "full", "calm"]);
});

test("a machine is held on battery, with something full screen, short of disk, or once its reports stop", () => {
  const gb = 1024 ** 3;

  const held = (
    more: Partial<MachineLoad>,
    after = 0,
    limits = defaultLoadLimits,
  ) =>
    holdOf(
      { reading: Object.assign({}, reading(10, 0), more), at: 0 },
      after,
      limits,
    );

  const disk = { disk: { free: 24 * gb, total: 100 * gb } };
  const noFloor = Object.assign({}, defaultLoadLimits, { minFreeDiskGb: 0 });

  expect(holdOf(undefined, 1_000_000, defaultLoadLimits)).toBeUndefined();
  expect(held({}, silentAfter)).toBeUndefined();
  expect(held({}, silentAfter + 1)).toBe("stale");
  expect(held({}, staleAfter * 10)).toBe("stale");
  expect(held({ fullscreen: true })).toBe("fullscreen");
  expect(held({ pluggedIn: false })).toBe("battery");
  expect(held({ pluggedIn: true, fullscreen: false })).toBeUndefined();
  expect(held(disk)).toBe("disk");
  expect(held(disk, 0, noFloor)).toBeUndefined();
});
