/**
 * The time-box as properties: every role has a default, an override wins, and
 * expiry gives exactly one warning turn between the wait and the interrupt.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import {
  defaultMinutes,
  expiry,
  graceMinutes,
  minutesFor,
  Phase,
  warning,
} from "./timebox.ts";

const roles = gen.constantFrom(
  "researcher",
  "investigator",
  "builder",
  "reviewer",
  "quick",
  "coordinator",
);

propTest(
  "a role's default applies without an override, and an override wins",
  property(roles, gen.int({ min: 1, max: 600 }), (role, minutes) => {
    expect(minutesFor(role)).toBe(defaultMinutes[role]);
    expect(minutesFor(role, minutes)).toBe(minutes);
    expect(minutesFor(role, 0)).toBe(defaultMinutes[role]);
  }),
);

propTest(
  "the defaults are 45, 30, 30, 15, 10 and 30",
  property(roles, (role) => {
    expect(defaultMinutes[role]).toBe(
      {
        researcher: 45,
        investigator: 30,
        builder: 30,
        reviewer: 15,
        quick: 10,
        coordinator: 30,
      }[role],
    );
  }),
);

propTest(
  "expiry waits, warns once, waits two more minutes, then interrupts",
  property(gen.int({ min: 1, max: 600 }), (minutes) => {
    const phases = expiry(minutes);

    expect(phases).toEqual([
      Phase.cases.Wait.make({ minutes }),
      Phase.cases.Warn.make({ text: warning }),
      Phase.cases.Wait.make({ minutes: graceMinutes }),
      Phase.cases.Interrupt.make({}),
    ]);
    expect(phases.filter(Phase.guards.Warn)).toHaveLength(1);
    expect(graceMinutes).toBe(2);
  }),
);
