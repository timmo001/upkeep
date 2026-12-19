/**
 * The Log's merge rules, as property tests: whatever mix of tailed entries and
 * pages of older ones arrives, in any order and with repeats, the list holds
 * every id that arrived exactly once, recent first; and a repeat changes
 * nothing. The talk parts are read from the four sentences the Coordinators
 * service writes.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { LogEntryId } from "@upkeep/api/ids";
import type { Entry } from "@upkeep/api/log/Schema";
import { DateTime } from "effect";
import { cursorAfter, mergePage, mergeTail, talkOf } from "./merge.ts";

const entry = (n: number): Entry => ({
  id: LogEntryId.make(`log_${String(n).padStart(3, "0")}`),
  at: DateTime.makeUnsafe(n * 1000),
  kind: "system",
  text: `entry ${n}`,
  notable: true,
  level: "info",
});

type Arrival =
  { readonly tail: number } | { readonly page: ReadonlyArray<number> };

// A small pool of ids, so the same one arrives again from the tail and a page
const arrival = gen.oneOf(
  gen.int({ min: 0, max: 11 }).map((tail): Arrival => ({ tail })),
  gen
    .array(gen.int({ min: 0, max: 11 }), { maxLength: 6 })
    .map((page): Arrival => ({ page })),
);

const merged = (arrivals: ReadonlyArray<Arrival>) =>
  arrivals.reduce<ReadonlyArray<Entry>>(
    (list, next) =>
      "tail" in next
        ? mergeTail(list, entry(next.tail))
        : mergePage(list, next.page.map(entry)),
    [],
  );

propTest(
  "any mix of tailed entries and pages keeps each id once, recent first",
  property(gen.array(arrival, { maxLength: 16 }), (arrivals) => {
    const seen = new Set(
      arrivals.flatMap((next) => ("tail" in next ? [next.tail] : next.page)),
    );

    expect(merged(arrivals).map((each) => each.id)).toEqual(
      [...seen].toSorted((a, b) => b - a).map((n) => entry(n).id),
    );
  }),
);

propTest(
  "an entry the list has already changes nothing",
  property(
    gen.array(arrival, { maxLength: 12 }),
    gen.int({ min: 0, max: 11 }),
    (arrivals, n) => {
      const list = merged([...arrivals, { tail: n }]);

      expect(mergeTail(list, entry(n))).toBe(list);
      expect(mergePage(list, [entry(n)])).toBe(list);
    },
  ),
);

// A cursor is an entry's id, or the end; a reconnect's newest page arrives
// again between the pages a reader has paged through
const cursor = gen
  .int({ min: 0, max: 11 })
  .map((n) => (n === 0 ? undefined : entry(n).id));

propTest(
  "the cursor for older rows never goes back, and never leaves the end",
  property(gen.array(cursor, { maxLength: 16 }), (arrivals) => {
    let held: ReturnType<typeof cursorAfter> = {
      next: undefined,
      exhausted: false,
    };

    for (const incoming of arrivals) {
      const after = cursorAfter(held, incoming);

      if (held.exhausted) expect(after.next).toBeUndefined();
      else if (held.next !== undefined && incoming !== undefined)
        expect(after.next).toEqual(incoming < held.next ? incoming : held.next);

      expect(after.exhausted).toEqual(held.exhausted || incoming === undefined);
      held = after;
    }
  }),
);

test("coordinator talk is read as the Coordinators service writes it", () => {
  expect(
    talkOf("Upkeep handed over work-1 to Home Assistant: take it"),
  ).toEqual({ kind: "handover", to: "Home Assistant" });
  expect(talkOf("General asked Kestrel: is it up?")).toEqual({
    kind: "ask",
    to: "Kestrel",
  });
  expect(talkOf("Kestrel replied to General: yes")).toEqual({
    kind: "reply",
    to: "General",
  });
  expect(talkOf("Groundwork sent Upkeep an FYI: a release")).toEqual({
    kind: "fyi",
    to: "Upkeep",
  });
  expect(talkOf("Started a worker")).toBeUndefined();
});
