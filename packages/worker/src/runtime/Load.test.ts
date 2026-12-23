import { expect, test } from "bun:test";
import {
  fullscreenFrom,
  inUseFrom,
  loadavg,
  meminfo,
  pressure,
  stat,
} from "./Load.ts";

const meminfoWith = (swapTotal: number, swapFree: number) =>
  [
    "MemTotal:       32000000 kB",
    "MemFree:         1000000 kB",
    "MemAvailable:    8000000 kB",
    `SwapTotal:      ${swapTotal} kB`,
    `SwapFree:       ${swapFree} kB`,
  ].join("\n");

test("/proc reads as memory, swap, threads, processor time, load and pressure", () => {
  expect(meminfo(meminfoWith(4_000_000, 1_000_000))).toEqual({
    memory: { used: 24_000_000 * 1024, total: 32_000_000 * 1024 },
    swap: { used: 3_000_000 * 1024, total: 4_000_000 * 1024 },
  });
  expect(meminfo(meminfoWith(0, 0))?.swap).toEqual({ used: 0, total: 0 });

  expect(
    stat(
      "cpu  100 0 50 800 50 0 0 0 20 0\ncpu0 50 0 25 400 25 0 0 0 10 0\ncpu1 50 0 25 400 25 0 0 0 10 0\nintr 1",
    ),
  ).toEqual({ busy: 150, total: 1000, threads: 2 });

  expect(loadavg("3.10 2.20 1.30 2/900 12345\n")).toBe(2.2);
  expect(
    pressure(
      "some avg10=1.00 avg60=2.50 avg300=3.00 total=9\nfull avg10=0.00 avg60=0.10 avg300=0.00 total=1",
    ),
  ).toBe(2.5);
});

test("System Bridge's files say whether someone is at the machine and something is full screen, or nothing", () => {
  const now = Date.parse("2026-12-18T12:00:00Z");

  const system = (
    data: {
      readonly idle_time?: number | null;
      readonly locked?: boolean | null;
    },
    updated = "2026-12-18T11:59:00Z",
  ) => inUseFrom(JSON.stringify({ module: "system", updated, data }), now);

  expect(system({ idle_time: 20, locked: false })).toBe(true);
  expect(system({ idle_time: 300, locked: false })).toBe(false);
  expect(system({ idle_time: 20, locked: true })).toBe(false);
  expect(system({ idle_time: null, locked: null })).toBe(false);
  expect(system({ idle_time: 20 }, "2026-12-18T11:56:59Z")).toBeUndefined();
  expect(inUseFrom("{", now)).toBeUndefined();

  const desktop = (...windows: ReadonlyArray<object>) =>
    fullscreenFrom(
      JSON.stringify({
        data: {
          windows: windows.map((window) => ({
            fullscreen: false,
            minimised: false,
            content_type: null,
            workspace: "1",
            display: "DP-1",
            ...window,
          })),
          workspaces: [
            { id: "1", active: true },
            { id: "2", active: false },
          ],
        },
      }),
    );

  expect(desktop({})).toBe(false);
  expect(desktop({ fullscreen: true })).toBe(true);
  expect(desktop({ content_type: "game" })).toBe(true);
  expect(
    desktop(
      { fullscreen: true, minimised: true },
      { fullscreen: true, workspace: "2" },
      { fullscreen: true, display: "AGENT-1" },
      { fullscreen: true, display: "OVERLAY" },
      { fullscreen: true, display: "HEADLESS-2" },
    ),
  ).toBe(false);
  expect(fullscreenFrom(JSON.stringify({ data: null }))).toBeUndefined();
});
