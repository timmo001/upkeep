/**
 * What `decision-check` gathers, as properties: a decision outside the range
 * is never gathered, an empty range finds nothing, only his written decisions
 * and answered ones count, and the result is in time order with no repeats.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import {
  daysOf,
  gather,
  rangeOf,
  within,
  type HeldDecision,
  type LogRow,
  type WikiDecisions,
} from "./range.ts";

const day = 24 * 60 * 60 * 1000;
const now = Date.UTC(2026, 11, 19, 12);

const at = gen.int({ min: -10 * day, max: 1 * day });

const held = gen.array(
  gen.record({
    kind: gen.constantFrom("decision", "output"),
    state: gen.constantFrom("answered", "open"),
    answered: gen.bool(),
    offset: at,
  }),
  { minLength: 0, maxLength: 6 },
);

const pages = gen.array(
  gen.record({
    offset: at,
    his: gen.array(gen.bool(), { minLength: 0, maxLength: 3 }),
  }),
  { minLength: 0, maxLength: 4 },
);

const rows = gen.array(
  gen.record({
    kind: gen.constantFrom("talk", "work", "run"),
    notable: gen.bool(),
    offset: at,
  }),
  { minLength: 0, maxLength: 6 },
);

const length = gen.constantFrom("day", "week");

propTest(
  "a decision outside the range is never gathered",
  property(
    length,
    held,
    pages,
    rows,
    (range, madeHeld, madePages, madeRows, cx) => {
      const inRange = rangeOf(now, range);

      const gathered = gather({
        range: inRange,
        held: madeHeld.map((each, index): HeldDecision => ({
          id: `h${index}`,
          title: "A decision",
          kind: each.kind,
          state: each.state,
          choices: [],
          ...(each.answered && { answer: { at: now + each.offset } }),
        })),
        pages: madePages.map((each, index): WikiDecisions => ({
          path: `p${index}`,
          updatedAt: now + each.offset,
          decisions: each.his.map((his, number) => ({
            heading: `d${number}`,
            text: "Decided",
            his,
          })),
        })),
        log: madeRows.map((each, index): LogRow => ({
          id: `l${index}`,
          kind: each.kind,
          notable: each.notable,
          text: "Said",
          at: now + each.offset,
        })),
      });

      cx.collect(gathered.length === 0 ? "none" : "some");

      for (const each of gathered) expect(within(each.at, inRange)).toBe(true);

      expect(new Set(gathered.map((each) => each.id)).size).toBe(
        gathered.length,
      );
      expect(gathered.map((each) => each.at)).toEqual(
        gathered.map((each) => each.at).toSorted((a, b) => a - b),
      );

      const answeredIn = madeHeld.filter(
        (each) =>
          each.kind === "decision" &&
          each.state === "answered" &&
          each.answered &&
          within(now + each.offset, inRange),
      ).length;

      expect(gathered.filter((each) => each.source === "held").length).toBe(
        answeredIn,
      );
    },
  ),
);

propTest(
  "an empty range finds nothing",
  property(held, pages, rows, (madeHeld, madePages, madeRows) => {
    const gathered = gather({
      range: { from: now, to: now - 1 },
      held: madeHeld.map((each, index): HeldDecision => ({
        id: `h${index}`,
        title: "A decision",
        kind: each.kind,
        state: each.state,
        choices: [],
        ...(each.answered && { answer: { at: now + each.offset } }),
      })),
      pages: madePages.map((each, index) => ({
        path: `p${index}`,
        updatedAt: now + each.offset,
        decisions: each.his.map((his, number) => ({
          heading: `d${number}`,
          text: "Decided",
          his,
        })),
      })),
      log: madeRows.map((each, index) => ({
        id: `l${index}`,
        kind: each.kind,
        notable: each.notable,
        text: "Said",
        at: now + each.offset,
      })),
    });

    expect(gathered).toEqual([]);
  }),
);

propTest(
  "the days of a range cover every instant in it",
  property(length, gen.int({ min: 0, max: day - 1 }), (range, offset) => {
    const inRange = rangeOf(now, range);
    const instant = inRange.from + offset;
    const days = daysOf(inRange);

    expect(days).toContain(new Date(instant).toISOString().slice(0, 10));
  }),
);

test("a held decision reads as its choice and its words", () => {
  const [found] = gather({
    range: rangeOf(now, "day"),
    held: [
      {
        id: "h1",
        title: "Ship it?",
        kind: "decision",
        state: "answered",
        choices: [{ id: "yes", label: "Yes" }],
        answer: { choice: "yes", text: "Friday", at: now - 1000 },
      },
    ],
    pages: [],
    log: [],
  });

  expect(found?.text).toBe("Ship it?: Yes: Friday");
  expect(found?.held).toBe("h1");
});
