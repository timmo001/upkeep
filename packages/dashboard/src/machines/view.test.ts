/**
 * The order of the Machines card's rows and what each one says.
 */
import { expect, test } from "bun:test";
import { MachineId } from "@upkeep/api/ids";
import type {
  LoadState,
  Machine,
  MachineHold,
} from "@upkeep/api/machines/Schema";
import { DateTime } from "effect";
import {
  drawnLoad,
  inUseNow,
  ordered,
  reason,
  rowWords,
  standingOf,
  stateWord,
  toneOf,
  waitingLimitWords,
} from "./view.ts";

const at = DateTime.makeUnsafe(0);

const machine = (
  id: string,
  {
    connected = true,
    state,
    hold,
    inUse,
    cause = "memory",
    runs,
  }: {
    connected?: boolean;
    state?: LoadState;
    hold?: MachineHold;
    inUse?: boolean;
    cause?: "memory" | "processor";
    runs?: number | undefined;
  } = {},
): Machine => ({
  id: MachineId.make(id),
  version: "1.0.0",
  protocol: 1,
  capabilities: {
    os: "linux",
    arch: "x64",
    runners: [],
    tools: [],
    steps: [],
  },
  placement: {
    lanes: 1,
    takesRuns: true,
    takesSessions: true,
    herdrHome: false,
  },
  connected,
  lastSeen: at,
  startedAt: at,
  ...(state !== undefined && {
    load: {
      state,
      since: at,
      ...(state !== "calm" && { cause }),
      reading: {
        at,
        memory: { used: 91, total: 100 },
        swap: { used: 88, total: 100 },
        processor: 35.4,
        loadAverage: 1,
        threads: 8,
        ...(inUse !== undefined && { inUse }),
      },
    },
  }),
  ...(hold !== undefined && { hold }),
  ...(runs !== undefined && { runs }),
});

test("stressed, busy, calm then off, by name within each", () => {
  const list = [
    machine("off", { connected: false }),
    machine("quiet"),
    machine("calm", { state: "calm" }),
    machine("busy", { state: "full" }),
    machine("stressed", { state: "stressed" }),
  ];

  expect(ordered(list).map((each) => String(each.id))).toEqual([
    "stressed",
    "busy",
    "calm",
    "quiet",
    "off",
  ]);
});

test("a row says what's short, Busy, the numbers, Connected or Off", () => {
  expect(rowWords(machine("a", { state: "stressed" }))).toBe(
    "Memory 91%, swap 88%",
  );
  expect(rowWords(machine("a", { state: "full" }))).toBe("Busy");
  expect(rowWords(machine("a", { state: "calm" }))).toBe(
    "Memory 91% · CPU 35%",
  );
  expect(rowWords(machine("a"))).toBe("Connected");
  expect(rowWords(machine("a", { connected: false }))).toBe("Off");
});

test("the reason is one sentence with how long", () => {
  expect(reason(machine("a", { state: "stressed" }), 120_000)).toBe(
    "Memory and swap are nearly full, for 2 minutes.",
  );
  expect(reason(machine("a", { state: "calm" }), 120_000)).toBeUndefined();
});

test("a held machine is busy, never stressed, and says what holds it", () => {
  const said = (hold: MachineHold) => {
    // A stale machine has no reading left
    const held = machine("a", {
      hold,
      ...(hold !== "stale" && { state: "calm" }),
    });

    return [
      standingOf(held),
      rowWords(held),
      stateWord(held),
      toneOf(held),
      reason(held, 0),
    ];
  };

  const busy = (row: string, state: string, why: string) => [
    "busy",
    row,
    state,
    "warning",
    why,
  ];

  expect(said("fullscreen")).toEqual(
    busy(
      "Full screen",
      "Full screen",
      "A game or full-screen app is open, so nothing new goes here.",
    ),
  );
  expect(said("battery")).toEqual(
    busy(
      "On battery",
      "On battery",
      "Running on battery, so nothing new goes here.",
    ),
  );
  expect(said("disk")).toEqual(
    busy(
      "Low disk",
      "Low disk",
      "Free disk space is below the limit, so nothing new goes here.",
    ),
  );
  expect(said("stale")).toEqual(
    busy(
      "No reading",
      "No reading",
      "Load readings stopped, so nothing new goes here.",
    ),
  );
  // The last reading is still there for a while, and isn't drawn
  expect(
    drawnLoad(machine("a", { state: "calm", hold: "stale" })),
  ).toBeUndefined();
  expect(
    drawnLoad(machine("a", { state: "calm", hold: "battery" })),
  ).toBeDefined();

  const stressed = machine("a", { state: "stressed", hold: "battery" });

  expect(standingOf(stressed)).toBe("stressed");
  expect(rowWords(stressed)).toBe("Memory 91%, swap 88%");
});

test("a processor all taken up is put down to agents and runs only while some are on it", () => {
  const said = (runs?: number) =>
    reason(machine("a", { state: "full", cause: "processor", runs }), 120_000);

  expect(said(1)).toBe(
    "Agents and runs already use all the processor they may have here, for 2 minutes.",
  );
  expect(said()).toBe(
    "More is waiting on the processor than it can run, for 2 minutes.",
  );
});

test("a machine in use says so with a chip while calm, and waiting under half used reads as not counted", () => {
  expect(reason(machine("a", { state: "full", inUse: true }), 120_000)).toBe(
    "Memory is filling up, for 2 minutes.",
  );
  expect(inUseNow(machine("a", { state: "calm", inUse: true }))).toBe(true);
  expect(inUseNow(machine("a", { state: "full", inUse: true }))).toBe(false);
  expect(
    inUseNow(machine("a", { state: "calm", inUse: true, hold: "disk" })),
  ).toBe(false);

  const said = (processorWaiting: number, processor: number) => {
    const { load } = machine("a", { state: "calm" });

    return (
      load &&
      waitingLimitWords({
        ...load,
        reading: { ...load.reading, processor, processorWaiting },
        limits: { memory: 75, swap: 55, processorWaiting: 30 },
      })
    );
  };

  expect(said(12.4, 20)).toBe("Processor waiting 12%, busy over 30%");
  expect(said(88, 20)).toBe("Processor waiting 88%, not counted under 50% CPU");
  expect(said(88, 73)).toBe("Processor waiting 88%, busy over 30%");
});
