/** Where a fix lands: the agent's row, held to a stricter one by the rules. */
import { expect, test } from "bun:test";
import { decide } from "./Rows";

const small = { lines: 4, files: ["src/a.ts"] };

test("the agent's row stands when the rules don't hold the fix stricter", () => {
  expect(decide("standard", "Small fix for a Copilot comment", small)).toEqual({
    row: "Small fix for a Copilot comment",
    outcome: "show",
    raised: false,
  });
});

test("a big fix or one touching translations is held to a stricter row", () => {
  expect(
    decide("standard", "Small fix for a Copilot comment", {
      lines: 80,
      files: ["src/a.ts"],
    }),
  ).toEqual({
    row: "New state or timing logic, or 60+ lines or 3+ files",
    outcome: "ask",
    raised: true,
  });

  expect(
    decide("light", "Check fix in real code, behaviour unchanged", {
      lines: 3,
      files: ["src/translations/en.json"],
    }).outcome,
  ).toBe("show");
});

test("the rules never loosen a row, and a row not in the table counts as the strictest", () => {
  expect(
    decide("strict", "Turning down a person's comment", {
      lines: 100,
      files: ["a.ts", "b.ts", "c.ts"],
    }).row,
  ).toBe("Turning down a person's comment");

  expect(decide("hands-off", "Made it better", small)).toEqual({
    row: "Something that should be separate",
    outcome: "follow-up",
    raised: false,
  });
});
