/**
 * A project with no mark gets its name and nothing to draw over it, so
 * `gw-mark` shows its letters. A logo that fails to load shows them too, which
 * Groundwork's own `mark.tear.tsx` checks.
 */
import { expect, test } from "bun:test";
import { markFor, noMarks } from "./marks.ts";

test("a project with no mark shows its letters", () => {
  for (const marks of [undefined, noMarks])
    expect(markFor(marks, "timmo001/aquorvex", "aquorvex")).toEqual({
      name: "aquorvex",
    });
});
