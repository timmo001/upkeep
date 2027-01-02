import { MachineId } from "@upkeep/api/ids";
import type { Ended } from "@upkeep/api/sessions/Schema";
import { expect, test } from "bun:test";
import { DateTime } from "effect";
import { endedAs, endedLine, heldWhole } from "./ended.ts";

const now = new Date(2026, 11, 31, 20, 0);

const line = (when: Date, ended?: Ended) =>
  endedLine(
    {
      role: "builder",
      endedAt: DateTime.fromDateUnsafe(when),
      ...(ended !== undefined && { ended }),
    },
    now,
  );

test("an ended session read whole is asked for nothing until it's carried on or moved", () => {
  const ended = {
    state: "ended" as const,
    endedAt: DateTime.fromDateUnsafe(now),
    machine: MachineId.make("station"),
  };

  const read = endedAs(ended);

  expect(heldWhole(read, ended)).toBe(true);
  // Never read after it ended
  expect(heldWhole(undefined, ended)).toBe(false);
  expect(heldWhole(read, { ...ended, state: "idle" })).toBe(false);
  expect(
    heldWhole(read, {
      ...ended,
      endedAt: DateTime.add(ended.endedAt, { minutes: 1 }),
    }),
  ).toBe(false);
  expect(heldWhole(read, { ...ended, machine: MachineId.make("laptop") })).toBe(
    false,
  );
});

test("says who and why where they're known, and closes the sentence once", () => {
  const today = new Date(2026, 11, 31, 18, 45);

  expect(
    line(today, { by: "agent", name: "General", reason: "its work is done." }),
  ).toMatch(/^General ended this agent at [^a-z]*(PM)?: its work is done\.$/);
  expect(line(today, { by: "gone" })).toMatch(
    /^This agent was gone from OpenCode at /,
  );
  expect(line(today)).toMatch(/^This agent ended at [\d:]+( PM)?\.$/);
});

test("says the day of an end that wasn't today, and the year of another year's", () => {
  expect(line(new Date(2026, 11, 31, 1, 0))).not.toContain(" on ");
  expect(line(new Date(2026, 11, 30, 23, 0))).toMatch(/ on [^,]*30.* at /);
  expect(line(new Date(2026, 11, 30, 23, 0))).not.toContain("2026");
  expect(line(new Date(2025, 11, 31, 18, 45))).toContain("2025");
});
