/**
 * The schedule, pure modules: which cron firings are due, with catch-up
 * after the server was down, and the work-time calendar the gate defers by.
 *
 * Catch-up fires a missed schedule once, however many firings it missed,
 * never once per missed firing. Firings more than 7 days old are let go.
 *
 * The work-time calendar is hours (days and a start and end in the zone) and
 * one day of leave, the local day the work-time command said he's away: leave
 * is only known for now, so `next` skips a leave day it knows about and
 * nothing beyond it.
 */
import type { When } from "@upkeep/api/automations/Schema";
import type { Settings } from "@upkeep/api/infra/Schema";
import { Cron, DateTime, Duration, Result } from "effect";

export interface DueInput {
  readonly cron: string;
  /** When it last fired, or nothing for a schedule that never has. */
  readonly last: DateTime.Utc | undefined;
  readonly now: DateTime.Utc;
  readonly zone: DateTime.TimeZone;
}

/** The one firing due now, the latest missed, or nothing. */
export type Due = (input: DueInput) => DateTime.Utc | undefined;

/**
 * The work-time calendar: the hours from `Settings.workTime` and his leave
 * from the work-time command.
 */
export interface WorkTime {
  readonly allows: (when: When, at: DateTime.Utc) => boolean;
  /** The next time `when` allows, from `at`. */
  readonly next: (when: When, at: DateTime.Utc) => DateTime.Utc;
}

export type Hours = Settings["workTime"];

const catchUpWindow = Duration.days(7);

export const due: Due = ({ cron, last, now, zone }) => {
  if (last === undefined) return undefined;

  const parsed = Cron.parse(cron, zone);

  if (Result.isFailure(parsed)) return undefined;

  // `prev` is strict, so look back from just after `now` to include a firing at `now`
  const latest = Result.try({
    try: () =>
      DateTime.makeUnsafe(
        Cron.prev(parsed.success, DateTime.add(now, { milliseconds: 1 })),
      ),
    catch: (cause) => cause,
  });

  if (Result.isFailure(latest)) return undefined;

  const firing = DateTime.toUtc(latest.success);

  if (
    DateTime.isLessThanOrEqualTo(firing, last) ||
    DateTime.isGreaterThan(firing, now) ||
    DateTime.isLessThan(firing, DateTime.subtractDuration(now, catchUpWindow))
  )
    return undefined;

  return firing;
};

const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

const minutesOf = (text: string) => {
  const [hours = "", minutes = ""] = text.split(":");
  const total = Number.parseInt(hours, 10) * 60 + Number.parseInt(minutes, 10);

  return Number.isNaN(total) ? 0 : total;
};

interface Local {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekDay: number;
}

const pad = (value: number) => String(value).padStart(2, "0");

const dayKey = (day: Local) => `${day.year}-${pad(day.month)}-${pad(day.day)}`;

const localParts = (at: DateTime.Utc, zone: DateTime.TimeZone) => {
  const parts = DateTime.toParts(DateTime.setZone(at, zone));

  return {
    day: {
      year: parts.year,
      month: parts.month,
      day: parts.day,
      weekDay: parts.weekDay,
    },
    minute: parts.hour * 60 + parts.minute,
  };
};

/** The local calendar day of `at` in `zone`, such as `2026-12-18`, for naming a day of leave. */
export const localDay = (at: DateTime.Utc, zone: DateTime.TimeZone) =>
  dayKey(localParts(at, zone).day);

const addDays = (day: Local, days: number): Local => {
  const parts = DateTime.toPartsUtc(
    DateTime.add(
      DateTime.makeUnsafe({
        year: day.year,
        month: day.month,
        day: day.day,
        hour: 12,
      }),
      { days },
    ),
  );

  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    weekDay: parts.weekDay,
  };
};

const searchDays = 15;

/** The calendar over `hours` in `zone`, with one local day of leave if he's away today. */
export const workTime = (
  hours: Hours,
  zone: DateTime.TimeZone,
  awayDay?: string,
): WorkTime => {
  const start = minutesOf(hours.start);
  const end = minutesOf(hours.end);

  const listed = (weekDay: number) =>
    hours.days.some((day) => day === weekdays[weekDay]);

  /** The minute ranges the hours cover on one local day, earliest first. */
  const intervals = (weekDay: number): Array<readonly [number, number]> => {
    if (start === end) return [];

    if (start < end) return listed(weekDay) ? [[start, end]] : [];

    return [
      ...(listed((weekDay + 6) % 7) ? [[0, end] as const] : []),
      ...(listed(weekDay) ? [[start, 24 * 60] as const] : []),
    ];
  };

  const instantOf = (day: Local, minute: number) => {
    if (minute >= 24 * 60) return instantOf(addDays(day, 1), 0);

    return DateTime.toUtc(
      DateTime.makeZonedUnsafe(
        {
          year: day.year,
          month: day.month,
          day: day.day,
          hour: Math.floor(minute / 60),
          minute: minute % 60,
          second: 0,
          millisecond: 0,
        },
        { timeZone: zone, adjustForTimeZone: true },
      ),
    );
  };

  /** The interval of work time `at` is in, if it is. */
  const within = (at: DateTime.Utc) => {
    const { day, minute } = localParts(at, zone);

    if (dayKey(day) === awayDay) return undefined;

    const found = intervals(day.weekDay).find(
      ([from, to]) => from <= minute && minute < to,
    );

    return found === undefined ? undefined : { day, to: found[1] };
  };

  const nextWork = (at: DateTime.Utc) => {
    const { day: today, minute } = localParts(at, zone);

    for (let offset = 0; offset < searchDays; offset++) {
      const day = offset === 0 ? today : addDays(today, offset);

      if (dayKey(day) === awayDay) continue;

      for (const [from, to] of intervals(day.weekDay)) {
        if (offset === 0 && to <= minute) continue;

        if (offset === 0 && from <= minute) return at;

        return DateTime.max(instantOf(day, from), at);
      }
    }

    return DateTime.add(at, { days: 7 });
  };

  const nextOvernight = (at: DateTime.Utc) => {
    let current = at;

    for (let step = 0; step < searchDays * 2; step++) {
      const inside = within(current);

      if (inside === undefined) return current;

      current = DateTime.max(
        instantOf(inside.day, inside.to),
        DateTime.add(current, { milliseconds: 1 }),
      );
    }

    return current;
  };

  return {
    allows: (when, at) => {
      switch (when) {
        case "any-time":
          return true;
        case "work-time":
          return within(at) !== undefined;
        case "overnight":
          return within(at) === undefined;
      }
    },
    next: (when, at) => {
      switch (when) {
        case "any-time":
          return at;
        case "work-time":
          return nextWork(at);
        case "overnight":
          return nextOvernight(at);
      }
    },
  };
};
