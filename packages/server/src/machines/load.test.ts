import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { MachineId } from "@upkeep/api/ids";
import { defaultLoadLimits, LoadLimits } from "@upkeep/api/infra/Schema";
import type { MachineLoad } from "@upkeep/api/machines/Schema";
import { DateTime, Schema, Struct } from "effect";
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

/** The machine judged, and limits that give it tighter ones while in use. */
const laptop = MachineId.make("laptop");

const tighter = Struct.assign(defaultLoadLimits, {
  machines: { [laptop]: { inUse: { memory: 65, processorWaiting: 15 } } },
});

/** The verdicts after each reading, taken at the given seconds. */
const verdicts = (
  readings: ReadonlyArray<readonly [number, MachineLoad]>,
  limits: LoadLimits = defaultLoadLimits,
) => {
  let before: Verdict | undefined;

  return readings.map(([seconds, each]) => {
    before = judge(before, each, seconds * 1000, limits, laptop);

    return before;
  });
};

const judged = (
  readings: ReadonlyArray<readonly [number, MachineLoad]>,
  limits: LoadLimits = defaultLoadLimits,
) => verdicts(readings, limits).map(({ state, cause }) => [state, cause]);

test("memory or swap over its limit makes a machine full after 30 seconds, and over its stressed limit at once, as an older worker's load does", () => {
  const first = (each: MachineLoad) => judged([[0, each]])[0];

  expect(first(reading(85, 75, 14.9))).toEqual(["calm", undefined]);
  expect(first(reading(86, 0))).toEqual(["full", "memory"]);
  expect(first(reading(10, 76))).toEqual(["full", "swap"]);
  expect(first(reading(10, 0, 15))).toEqual(["full", "processor"]);

  for (const [each, cause] of [
    [reading(76, 0), "memory"],
    [reading(10, 56), "swap"],
  ] as const)
    expect(
      judged([
        [0, each],
        [15, each],
        [30, each],
      ]),
    ).toEqual([
      ["calm", undefined],
      ["calm", undefined],
      ["full", cause],
    ]);

  // A dip starts the 30 seconds again
  expect(
    judged([
      [0, reading(76, 0)],
      [15, reading(75, 0)],
      [30, reading(76, 0)],
      [45, reading(76, 0)],
    ]).at(-1),
  ).toEqual(["calm", undefined]);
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

test("full clears after 30 seconds well under, and stressed after 60", () => {
  const calm = reading(69, 44, 10.9);

  const states = judged([
    [0, reading(80, 0)],
    [30, reading(80, 0)],
    [45, calm],
    // Under full but not under the lower limit, so it starts again
    [60, reading(72, 0)],
    [75, calm],
    [90, calm],
    [105, calm],
  ]).map(([state]) => state);

  expect(states).toEqual([
    "calm",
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

test("a machine in use with limits of its own for that is full at them, and calms down under them", () => {
  const used = (memory: number, load = 1) =>
    Object.assign({}, reading(memory, 0, load), { inUse: true });

  // Without its own, being in use changes nothing
  expect(judged([[0, used(66, 8)]])).toEqual([["calm", undefined]]);
  expect(judged([[0, used(10, 8)]], tighter)).toEqual([["full", "processor"]]);
  expect(judged([[0, reading(66, 0, 8)]], tighter)).toEqual([
    ["calm", undefined],
  ]);

  // 61% is within 5 points of 65, so it stays; 59% clears after 30 seconds
  expect(
    judged(
      [
        [0, used(66)],
        [30, used(66)],
        [45, used(61)],
        [90, used(61)],
        [105, used(59)],
        [135, used(59)],
      ],
      tighter,
    ).map(([state]) => state),
  ).toEqual(["calm", "full", "full", "full", "full", "calm"]);
});

/** A reading whose processor is flat out, with how much waits for it and OpenCode's answer in milliseconds. */
const pressed = (
  processorWaiting: number,
  opencodeAnswerMs?: number,
  inUse = false,
): MachineLoad =>
  Object.assign(
    {},
    reading(10, 0, 100),
    { processorWaiting, inUse },
    opencodeAnswerMs === undefined ? {} : { opencodeAnswerMs },
  );

/** What a machine is after each reading, 15 seconds apart. */
const every15 = (...readings: ReadonlyArray<MachineLoad>) =>
  judged(
    readings.map((each, index) => [index * 15, each] as const),
    tighter,
  );

test("a machine is full once programs have waited for the processor for 30 seconds, and clears after 30 under half", () => {
  // A processor flat out with nobody waiting isn't full
  expect(every15(pressed(0), pressed(0), pressed(29), pressed(29))).toEqual(
    Array(4).fill(["calm", undefined]),
  );

  expect(every15(pressed(30), pressed(35), pressed(30))).toEqual([
    ["calm", undefined],
    ["calm", undefined],
    ["full", "processor"],
  ]);

  // A dip starts the 30 seconds again
  expect(
    every15(pressed(30), pressed(29), pressed(30), pressed(30)).at(-1),
  ).toEqual(["calm", undefined]);

  // 15% is half the limit, so it stays; under it clears after 30 seconds
  expect(
    every15(
      ...[30, 30, 30, 15, 15, 15, 15, 15, 14, 14, 14].map((each) =>
        pressed(each),
      ),
    ).map(([state]) => state),
  ).toEqual(["calm", "calm", ...Array(8).fill("full"), "calm"]);

  // In use, 15% is enough
  expect(
    every15(
      pressed(15, undefined, true),
      pressed(15, undefined, true),
      pressed(15, undefined, true),
    ).at(-1),
  ).toEqual(["full", "processor"]);
});

test("waiting for the processor counts only while at least half of it is used", () => {
  const capped = (processor: number) =>
    Object.assign({}, pressed(88, undefined, true), { processor });

  expect(every15(...Array(3).fill(capped(13))).at(-1)).toEqual([
    "calm",
    undefined,
  ]);

  expect(every15(...Array(3).fill(capped(50))).at(-1)).toEqual([
    "full",
    "processor",
  ]);

  // One that was full clears after 30 seconds, however much still waits
  expect(
    every15(...Array(3).fill(capped(90)), ...Array(3).fill(capped(20))).map(
      ([state]) => state,
    ),
  ).toEqual(["calm", "calm", "full", "full", "full", "calm"]);
});

test("a machine is full once OpenCode has taken a second to answer for 30 seconds", () => {
  expect(every15(pressed(0, 1400), pressed(0, 1000), pressed(0, 1400))).toEqual(
    [
      ["calm", undefined],
      ["calm", undefined],
      ["full", "opencode"],
    ],
  );

  // Half a second keeps it full; one with no answer time isn't kept by it
  const slow = [pressed(0, 1400), pressed(0, 1400), pressed(0, 1400)];

  const after = (each: MachineLoad) =>
    every15(...slow, each, each, each, each, each).at(-1)?.[0];

  expect(after(pressed(0, 500))).toBe("full");
  expect(after(pressed(0, 499))).toBe("calm");
  expect(after(pressed(0))).toBe("calm");
});

const step = gen.record({
  seconds: gen.int({ min: 1, max: 60 }),
  waiting: gen.constantFrom(0, 14, 15, 29, 30, 60),
  answer: gen.constantFrom(0, 499, 500, 999, 1000, 2000),
});

propTest(
  "the processor and OpenCode can't make the state flip faster than 30 seconds",
  property(gen.array(step, { maxLength: 60 }), (steps) => {
    let now = 0;

    const taken = steps.map(({ seconds, waiting, answer }) => {
      now += seconds * 1000;

      return { now, waiting, answer };
    });

    const states = verdicts(
      taken.map(
        (each) =>
          [each.now / 1000, pressed(each.waiting, each.answer)] as const,
      ),
    ).map(({ state }) => state);

    /** How long `holds` has been true without a break up to `index`. */
    const heldFor = (
      index: number,
      holds: (each: (typeof taken)[number]) => boolean,
    ) => {
      let first = index + 1;

      for (; first > 0; first -= 1) {
        const before = taken[first - 1];

        if (before === undefined || !holds(before)) break;
      }

      return (taken[index]?.now ?? 0) - (taken[first]?.now ?? Infinity);
    };

    states.forEach((state, index) => {
      if (state === (states[index - 1] ?? "calm")) return;

      if (state === "full")
        expect(
          Math.max(
            heldFor(index, (each) => each.waiting >= 30),
            heldFor(index, (each) => each.answer >= 1000),
          ),
        ).toBeGreaterThanOrEqual(30_000);
      else
        expect(
          heldFor(index, (each) => each.waiting < 15 && each.answer < 500),
        ).toBeGreaterThanOrEqual(30_000);
    });
  }),
);

test("limits saved with a load multiple or an in-use limit for all still read, without them", () => {
  expect(
    Schema.decodeUnknownSync(LoadLimits)({
      full: { memory: 75, swap: 55 },
      stressed: { memory: 85, swap: 75 },
      loadMultiple: 2,
      inUse: { memory: 50, loadMultiple: 0.6 },
    }),
  ).toEqual({
    full: { memory: 75, swap: 55 },
    stressed: { memory: 85, swap: 75 },
  });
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
