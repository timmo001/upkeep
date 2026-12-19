/**
 * Kestrel's health as properties: a status within every threshold finds
 * nothing; each breach is found as its own problem; and an open problem is
 * reported once until it clears, then again if it returns.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import {
  classify,
  percentFree,
  problemsOf,
  type Problem,
  type Source,
  type Status,
  type Thresholds,
} from "./problems.ts";

const thresholds: Thresholds = {
  clockSkewSeconds: 30,
  minFreePercent: 10,
  gapMinutes: 15,
};

const minute = 60 * 1000;
const now = Date.UTC(2026, 11, 19, 12, 0, 0);

const wall = (millis: number) => new Date(millis).toISOString().slice(0, 19);

const camera = gen.record({
  tail: gen.int({ min: 0, max: 15 }),
  pieces: gen.array(
    gen.record({
      length: gen.int({ min: 1, max: 30 }),
      gap: gen.int({ min: 0, max: 15 }),
    }),
    { minLength: 1, maxLength: 4 },
  ),
});

const source = gen.record({
  skew: gen.int({ min: -30, max: 30 }),
  free: gen.int({ min: 10, max: 100 }),
  cameras: gen.array(camera, { minLength: 0, maxLength: 3 }),
});

interface Camera {
  readonly tail: number;
  readonly pieces: ReadonlyArray<{
    readonly length: number;
    readonly gap: number;
  }>;
}

/** Recordings built back from now, each gap and the tail within the threshold. */
const recordingsOf = (made: Camera) => {
  let end = now - made.tail * minute;

  return made.pieces.map((piece) => {
    const recording = {
      begin: wall(end - piece.length * minute),
      end: wall(end),
    };

    end = end - piece.length * minute - piece.gap * minute;

    return recording;
  });
};

propTest(
  "a status within every threshold finds nothing",
  property(gen.array(source, { minLength: 0, maxLength: 3 }), (made, cx) => {
    cx.collect(made.length === 0 ? "no sources" : "sources");

    const status: Status = {
      now: wall(now),
      sources: made.map((each, index): Source => ({
        id: `s${index}`,
        connected: true,
        since: null,
        error: null,
        details: {
          clock: wall(now + each.skew * 1000),
          storage: [
            { name: "disk", state: `Normal, ${each.free}% free`, ok: true },
          ],
          cameras: each.cameras.map((one, number) => ({
            camera: `c${number}`,
            recordings: recordingsOf(one),
          })),
        },
      })),
    };

    expect(problemsOf(status, thresholds)).toEqual([]);
  }),
);

propTest(
  "each breach is a problem of its own kind",
  property(
    gen.int({ min: 31, max: 600 }),
    gen.int({ min: 0, max: 9 }),
    gen.int({ min: 16, max: 90 }),
    (skew, free, gap) => {
      const status: Status = {
        now: wall(now),
        sources: [
          {
            id: "off",
            connected: false,
            since: null,
            error: "Refused",
          },
          {
            id: "on",
            connected: true,
            since: null,
            error: null,
            details: {
              clock: wall(now + skew * 1000),
              storage: [{ name: "disk", state: `${free}% free`, ok: true }],
              cameras: [
                {
                  camera: "door",
                  recordings: [
                    {
                      begin: wall(now - (gap + 20) * minute),
                      end: wall(now - (gap + 10) * minute),
                    },
                    {
                      begin: wall(now - 10 * minute),
                      end: wall(now - minute),
                    },
                  ].toSorted((a, b) => a.begin.localeCompare(b.begin)),
                },
              ],
            },
          },
        ],
      };

      const kinds = problemsOf(status, thresholds)
        .map((problem) => `${problem.source}:${problem.kind}`)
        .toSorted();

      expect(kinds).toEqual([
        "off:connection",
        "on:clock",
        "on:gap",
        "on:storage",
      ]);
    },
  ),
);

const keys = gen.array(gen.constantFrom("a", "b", "c", "d", "e"), {
  minLength: 0,
  maxLength: 5,
});

const problem = (key: string): Problem => ({
  key,
  source: key,
  kind: "connection",
  since: "2026-12-19T12:00:00",
  detail: "Not connected",
});

propTest(
  "an open problem is reported once until it clears",
  property(keys, keys, keys, (first, second, third, cx) => {
    const look = (current: ReadonlyArray<string>, open: ReadonlySet<string>) =>
      classify({
        current: [...new Set(current)].map(problem),
        open,
      });

    let open = new Set<string>();
    const reported: Array<string> = [];

    for (const current of [first, second, third]) {
      const { fresh, cleared } = look(current, open);

      for (const each of fresh) {
        // never reported while it was still open
        expect(open.has(each.key)).toBe(false);
        reported.push(each.key);
      }

      for (const key of cleared) expect(current).not.toContain(key);

      open = new Set(current);

      // looking again at the same state reports nothing new
      expect(look(current, open).fresh).toEqual([]);
      expect(look(current, open).cleared).toEqual([]);
    }

    cx.collect(reported.length === 0 ? "none" : "some");
  }),
);

propTest(
  "storage's free share reads out of its state",
  property(gen.int({ min: 0, max: 100 }), (free) => {
    expect(percentFree(`Normal, ${free}% free`)).toBe(free);
    expect(percentFree(`free: ${free}%`)).toBe(free);
    expect(percentFree("Normal")).toBeUndefined();
  }),
);
