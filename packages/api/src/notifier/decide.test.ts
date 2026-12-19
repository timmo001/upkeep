/**
 * The notification decider's property tests: a recent key is never sent;
 * urgent and active notifications are sent at any hour unless they're
 * duplicates or have no targets; nothing else is sent at night, at weekends
 * or while away; and a quiet Saturday night is `weekend`.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { DateTime, Predicate } from "effect";
import { CoordinatorId, MachineId } from "../ids.ts";
import { decide } from "./decide.ts";
import { Decision, Target, type Notification } from "./Schema.ts";

const hour = 60 * 60 * 1000;

const phone = Target.cases.Phone.make({ subscription: "sub_1" });
const desktop = Target.cases.Desktop.make({ machine: MachineId.make("desk") });

const zoned = (millis: number, offsetHours: number) =>
  DateTime.setZone(
    DateTime.makeUnsafe(millis),
    DateTime.zoneMakeOffset(offsetHours * hour),
  );

const start = Date.parse("2026-01-01T00:00:00Z");

const input = gen.record({
  urgent: gen.bool(),
  active: gen.bool(),
  workTime: gen.bool(),
  away: gen.bool(),
  offset: gen.int({ min: -12, max: 14 }),
  at: gen.int({ min: 0, max: 400 * 24 * 60 }),
  targets: gen.constantFrom([phone], [desktop], [phone, desktop], []),
  recent: gen.bool(),
});

const build = (value: {
  readonly urgent: boolean;
  readonly active: boolean;
  readonly workTime: boolean;
  readonly away: boolean;
  readonly offset: number;
  readonly at: number;
  readonly targets: ReadonlyArray<Target>;
  readonly recent: boolean;
}) => {
  const notification: Notification = {
    title: "Something",
    body: "",
    coordinator: CoordinatorId.make("general"),
    urgent: value.urgent,
    active: value.active,
    key: "k1",
  };

  return {
    notification,
    now: zoned(start + value.at * 60_000, value.offset),
    workTime: value.workTime,
    away: value.away,
    targets: value.targets,
    recentKeys: value.recent ? ["other", "k1"] : ["other"],
  };
};

propTest(
  "a recent key is never sent",
  property(input, (value, cx) => {
    const decision = decide(build({ ...value, recent: true }));

    cx.collect(value.targets.length === 0 ? "untargeted" : "targeted");

    expect(decision).toEqual(
      Decision.cases.Quiet.make({ reason: "duplicate" }),
    );
  }),
);

propTest(
  "urgent and active notifications are sent at any hour unless duplicate or untargeted",
  property(input, (value, cx) => {
    const asked = { ...value, recent: false, urgent: true };
    const decision = decide(build(asked));

    cx.collect(value.workTime ? "work time" : "off hours");

    expect(decision).toEqual(
      value.targets.length === 0
        ? Decision.cases.Quiet.make({ reason: "muted" })
        : Decision.cases.Sent.make({ targets: value.targets }),
    );

    expect(decide(build({ ...asked, urgent: false, active: true }))).toEqual(
      decision,
    );
  }),
);

propTest(
  "nothing else is sent at night, at weekends or while away",
  property(input, (value, cx) => {
    const asked = build({
      ...value,
      recent: false,
      urgent: false,
      active: false,
    });

    const decision = decide(asked);

    cx.collect(Predicate.isTagged(decision, "Sent") ? "sent" : decision.reason);

    if (Predicate.isTagged(decision, "Sent")) {
      expect(value.workTime).toBe(true);
      expect(value.away).toBe(false);
      expect(value.targets.length).toBeGreaterThan(0);
    } else if (value.targets.length > 0 && (value.away || !value.workTime)) {
      expect(["away", "night", "weekend"]).toContain(decision.reason);
    }
  }),
);

propTest(
  "a quiet Saturday or Sunday is weekend, any other off-hours day is night",
  property(
    gen.record({
      offset: gen.int({ min: -12, max: 14 }),
      at: gen.int({ min: 0, max: 400 * 24 * 60 }),
    }),
    (value, cx) => {
      const now = zoned(start + value.at * 60_000, value.offset);
      const day = DateTime.toParts(now).weekDay;

      const decision = decide({
        notification: {
          title: "Something",
          body: "",
          urgent: false,
          active: false,
          key: "k1",
        },
        now,
        workTime: false,
        away: false,
        targets: [phone],
        recentKeys: [],
      });

      cx.collect(day === 0 || day === 6 ? "weekend" : "weekday");

      expect(decision).toEqual(
        Decision.cases.Quiet.make({
          reason: day === 0 || day === 6 ? "weekend" : "night",
        }),
      );
    },
  ),
);
