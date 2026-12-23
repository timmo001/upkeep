/**
 * The order of the Machines card's rows and what each one says.
 */
import { expect, test } from "bun:test";
import { MachineId } from "@upkeep/api/ids";
import type { LoadState, Machine } from "@upkeep/api/machines/Schema";
import { DateTime } from "effect";
import { ordered, reason, rowWords } from "./view.ts";

const at = DateTime.makeUnsafe(0);

const machine = (
  id: string,
  { connected = true, state }: { connected?: boolean; state?: LoadState } = {},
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
      ...(state !== "calm" && { cause: "memory" as const }),
      reading: {
        at,
        memory: { used: 91, total: 100 },
        swap: { used: 88, total: 100 },
        processor: 35.4,
        loadAverage: 1,
        threads: 8,
      },
    },
  }),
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
