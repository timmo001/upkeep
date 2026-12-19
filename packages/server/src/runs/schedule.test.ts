/**
 * Property tests of the pure schedule: `due` returns at most one firing
 * however long the server was down, the latest, never one at or before
 * `last`, and nothing for a schedule that never fired; and the work-time
 * calendar over generated hours, weekends, nights and a day of leave:
 * `work-time` and `overnight` never both allow, `next` always allows and is
 * never before `at`.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { Weekday } from "@upkeep/api/infra/Schema";
import { Cron, DateTime, Predicate, Result } from "effect";
import { due, type Hours, localDay, workTime } from "./schedule.ts";

const utc = DateTime.zoneMakeOffset(0);
const india = DateTime.zoneMakeOffset(330 * 60 * 1000);
const zones = [utc, india] as const;

const crons = [
  "*/5 * * * *",
  "0 * * * *",
  "30 9 * * 1-5",
  "0 3 * * *",
  "0 0 1 * *",
  "15 22 * * 5",
] as const;

/** A Monday midnight, the start of every generated calendar. */
const base = DateTime.makeUnsafe("2026-12-14T00:00:00.000Z");

const after = (minutes: number) => DateTime.add(base, { minutes });

const day = 24 * 60;

propTest(
  "due returns at most one firing, the latest after last and not after now, and never one at or before last",
  property(
    gen.constantFrom(...crons),
    gen.constantFrom(...zones),
    gen.int({ min: 0, max: 4 * day }),
    gen.int({ min: 0, max: 12 * day }),
    (cron, zone, nowAt, missed) => {
      const now = after(nowAt);
      const last = DateTime.subtract(now, { minutes: missed });
      const firing = due({ cron, last, now, zone });

      if (firing === undefined) return;

      const parsed = Result.getOrThrow(Cron.parse(cron, zone));

      expect(Cron.match(parsed, firing)).toBe(true);
      expect(DateTime.isGreaterThan(firing, last)).toBe(true);
      expect(DateTime.isLessThanOrEqualTo(firing, now)).toBe(true);

      // the latest: the next firing after it is already in the future
      expect(
        DateTime.isGreaterThan(
          DateTime.makeUnsafe(Cron.next(parsed, firing)),
          now,
        ),
      ).toBe(true);
    },
  ),
);

propTest(
  "a schedule fires once after any downtime within a week, and a never-fired schedule returns nothing",
  property(
    gen.constantFrom(...crons),
    gen.int({ min: 8 * day, max: 12 * day }),
    gen.int({ min: 1, max: 6 * day }),
    (cron, nowAt, missed) => {
      const now = after(nowAt);

      expect(due({ cron, last: undefined, now, zone: utc })).toBeUndefined();

      const firing = due({
        cron,
        last: DateTime.subtract(now, { minutes: missed }),
        now,
        zone: utc,
      });

      // every cron here fires at least monthly; a missed one fires when a firing fell in the gap
      const parsed = Result.getOrThrow(Cron.parse(cron, utc));

      const first = DateTime.makeUnsafe(
        Cron.next(parsed, DateTime.subtract(now, { minutes: missed })),
      );

      expect(firing === undefined).toBe(DateTime.isGreaterThan(first, now));
    },
  ),
);

test("a firing more than a week old is let go", () => {
  const now = DateTime.makeUnsafe("2026-12-20T12:00:00.000Z");
  const last = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");

  expect(due({ cron: "0 0 1 * *", last, now, zone: utc })).toBeUndefined();

  expect(due({ cron: "0 3 * * *", last, now, zone: utc })).toEqual(
    DateTime.makeUnsafe("2026-12-20T03:00:00.000Z"),
  );
});

test("a firing exactly at now is due", () => {
  const now = DateTime.makeUnsafe("2026-12-20T03:00:00.000Z");
  const last = DateTime.makeUnsafe("2026-12-19T03:00:00.000Z");

  expect(due({ cron: "0 3 * * *", last, now, zone: utc })).toEqual(now);
  expect(due({ cron: "0 3 * * *", last: now, now, zone: utc })).toBeUndefined();
});

const weekdays = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

const hoursOf = (
  days: ReadonlyArray<Weekday>,
  start: number,
  length: number,
): Hours => {
  const clock = (minutes: number) =>
    `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

  return { days, start: clock(start), end: clock(start + length) };
};

const hours = gen.record({
  days: gen.array(gen.constantFrom(...weekdays), {
    minLength: 1,
    maxLength: 7,
  }),
  start: gen.int({ min: 0, max: 1000 }),
  length: gen.int({ min: 30, max: 400 }),
});

propTest(
  "work-time and overnight never both allow, any-time always does, and work-time only allows inside the hours",
  property(
    hours,
    gen.constantFrom(...zones),
    gen.int({ min: 0, max: 21 * day }),
    gen.option(gen.int({ min: 0, max: 21 })),
    (spec, zone, at, away) => {
      const here = after(at);

      const awayDay = Predicate.isNotNullish(away)
        ? localDay(after(away * day), zone)
        : undefined;

      const calendar = workTime(
        hoursOf(spec.days, spec.start, spec.length),
        zone,
        awayDay,
      );

      const work = calendar.allows("work-time", here);
      const night = calendar.allows("overnight", here);

      expect(work && night).toBe(false);
      expect(work || night).toBe(true);
      expect(calendar.allows("any-time", here)).toBe(true);

      if (work) {
        const parts = DateTime.toParts(DateTime.setZone(here, zone));
        const minute = parts.hour * 60 + parts.minute;

        expect(minute).toBeGreaterThanOrEqual(spec.start);
        expect(minute).toBeLessThan(spec.start + spec.length);
        expect<ReadonlyArray<string | undefined>>(spec.days).toContain(
          weekdays[(parts.weekDay + 6) % 7],
        );
        expect(localDay(here, zone)).not.toBe(awayDay);
      }
    },
  ),
);

propTest(
  "next always allows and is never before at",
  property(
    hours,
    gen.constantFrom(...zones),
    gen.int({ min: 0, max: 21 * day }),
    gen.option(gen.int({ min: 0, max: 21 })),
    gen.constantFrom("work-time", "overnight", "any-time"),
    (spec, zone, at, away, when) => {
      const here = after(at);

      const calendar = workTime(
        hoursOf(spec.days, spec.start, spec.length),
        zone,
        Predicate.isNotNullish(away)
          ? localDay(after(away * day), zone)
          : undefined,
      );

      const next = calendar.next(when, here);

      expect(DateTime.isGreaterThanOrEqualTo(next, here)).toBe(true);
      expect(calendar.allows(when, next)).toBe(true);
    },
  ),
);

test("hours that span midnight belong to the day they start", () => {
  const calendar = workTime(
    { days: ["fri"], start: "22:00", end: "06:00" },
    utc,
  );

  const at = (text: string) => DateTime.makeUnsafe(text);

  expect(calendar.allows("work-time", at("2026-12-18T23:00:00.000Z"))).toBe(
    true,
  );
  expect(calendar.allows("work-time", at("2026-12-19T05:59:00.000Z"))).toBe(
    true,
  );
  expect(calendar.allows("work-time", at("2026-12-19T06:00:00.000Z"))).toBe(
    false,
  );
  expect(calendar.allows("work-time", at("2026-12-18T05:00:00.000Z"))).toBe(
    false,
  );

  expect(calendar.next("work-time", at("2026-12-14T12:00:00.000Z"))).toEqual(
    at("2026-12-18T22:00:00.000Z"),
  );
});

test("the default hours: Friday night waits until Monday, a weekday morning until 07:00, and a day of leave is skipped", () => {
  const normal = {
    days: ["mon", "tue", "wed", "thu", "fri"],
    start: "07:00",
    end: "22:00",
  } satisfies Hours;

  const at = (text: string) => DateTime.makeUnsafe(text);
  const calendar = workTime(normal, utc);

  expect(calendar.next("work-time", at("2026-12-18T22:00:00.000Z"))).toEqual(
    at("2026-12-21T07:00:00.000Z"),
  );

  expect(calendar.next("work-time", at("2026-12-15T03:30:00.000Z"))).toEqual(
    at("2026-12-15T07:00:00.000Z"),
  );

  expect(calendar.next("overnight", at("2026-12-15T12:00:00.000Z"))).toEqual(
    at("2026-12-15T22:00:00.000Z"),
  );

  expect(calendar.next("overnight", at("2026-12-19T12:00:00.000Z"))).toEqual(
    at("2026-12-19T12:00:00.000Z"),
  );

  const leave = workTime(normal, utc, "2026-12-15");

  expect(leave.allows("work-time", at("2026-12-15T12:00:00.000Z"))).toBe(false);
  expect(leave.allows("overnight", at("2026-12-15T12:00:00.000Z"))).toBe(true);

  expect(leave.next("work-time", at("2026-12-15T12:00:00.000Z"))).toEqual(
    at("2026-12-16T07:00:00.000Z"),
  );
});

test("hours in a zone are the zone's, not UTC's", () => {
  const calendar = workTime(
    { days: ["mon"], start: "07:00", end: "22:00" },
    india,
  );

  // 02:00 UTC on Monday is 07:30 in India
  expect(
    calendar.allows(
      "work-time",
      DateTime.makeUnsafe("2026-12-14T02:00:00.000Z"),
    ),
  ).toBe(true);

  expect(
    calendar.allows(
      "work-time",
      DateTime.makeUnsafe("2026-12-14T01:00:00.000Z"),
    ),
  ).toBe(false);
});
