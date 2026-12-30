import { expect, test } from "bun:test";
import { blankProblem, refill } from "./pull.ts";

test("a blank is only one that's named, in the text, and nowhere else", () => {
  const text = "Docs: {{upkeep:docs}} and {{ states('sun.sun') }}";

  expect(blankProblem("A change", text, ["docs"])).toBeUndefined();
  expect(blankProblem("A change", text, [])).toContain("isn't named");
  expect(blankProblem("A change", "Docs:", ["docs"])).toContain("has no");
  expect(blankProblem("{{upkeep:docs}}", text, ["docs"])).toContain("title");
  expect(blankProblem("A change", text, ["docs", "docs"])).toContain("twice");
  expect(blankProblem("A change", text, ["Docs"])).toContain("small letters");
});

test("a blank isn't written into a text that was changed since it was sent", () => {
  expect(
    refill(
      "- [x] Tried\r\nDocs: \r",
      "- [ ] Tried\nDocs: ",
      "- [ ] Tried\nDocs: o/r#2",
    ),
  ).toBe("- [x] Tried\r\nDocs: o/r#2");
  expect(refill("Docs: mine", "Docs: ", "Docs: o/r#2")).toBeUndefined();
  expect(refill("Docs: \nMore", "Docs: ", "Docs: o/r#2")).toBeUndefined();
});
