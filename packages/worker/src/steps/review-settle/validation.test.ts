/**
 * Properties of what a review's landing decides from text: the validation
 * command is the item's own before the repository's check, and removing the run
 * trailers touches only trailer lines.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { validation, withoutRunTrailers } from "./validation.ts";

test("the item's command wins, then the repository's check, then nothing", () => {
  expect(validation("mise run validate", true)).toBe("mise run validate");
  expect(validation("mise run validate", false)).toBe("mise run validate");
  expect(validation(undefined, true)).toBe("mise run check");
  expect(validation(undefined, false)).toBeUndefined();
});

const lines = gen.array(
  gen.constantFrom(
    "Subject: [PATCH] Change",
    "Upkeep-Run: run_01ABC",
    "Co-authored-by: Someone <a@b.c>",
    "+Upkeep-Run: in a file",
    " context line",
    "-removed",
    "",
  ),
  { minLength: 0, maxLength: 12 },
);

propTest(
  "removing the run trailers drops only lines that start with the trailer, and is idempotent",
  property(lines, (all) => {
    const patch = `${all.join("\n")}\n`;
    const stripped = withoutRunTrailers(patch);

    expect(stripped.split("\n").filter((line) => line !== "")).toEqual(
      patch
        .split("\n")
        .filter((line) => line !== "" && !line.startsWith("Upkeep-Run:")),
    );
    expect(withoutRunTrailers(stripped)).toBe(stripped);
  }),
);
