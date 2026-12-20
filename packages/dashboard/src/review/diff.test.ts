/**
 * Properties of the diff the Review sheet draws: with enough context the
 * patch holds both sides exactly, every hunk's header counts its own lines,
 * and a change that changes nothing draws nothing.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { changeOf, unified } from "./diff.ts";

const words = ["alpha", "beta", "gamma", "- item", "", "### Entry", "+ plus"];

const text = gen.array(gen.constantFrom(...words), {
  minLength: 0,
  maxLength: 12,
});

const body = (lines: ReadonlyArray<string>) => lines.join("\n").trimEnd();

const bodyOf = (patch: string) => patch.split("\n").slice(2);

propTest(
  "with all the context the patch holds both sides exactly",
  property(text, text, (before, after) => {
    const a = body(before);
    const b = body(after);

    const { patch } = unified(
      "page.md",
      { before: a, after: b, line: 0 },
      1000,
    );

    if (a === b) {
      expect(patch).toEqual("");

      return;
    }

    const lines = bodyOf(patch).filter((line) => !line.startsWith("@@"));
    const old = lines.filter((line) => line[0] !== "+").map((l) => l.slice(1));
    const now = lines.filter((line) => line[0] !== "-").map((l) => l.slice(1));

    expect(old.join("\n")).toEqual(a);
    expect(now.join("\n")).toEqual(b);
  }),
);

propTest(
  "every hunk header counts the lines under it, and the totals match",
  property(
    text,
    text,
    gen.int({ min: 0, max: 4 }),
    (before, after, context) => {
      const a = body(before);
      const b = body(after);

      const made = unified(
        "page.md",
        { before: a, after: b, line: 4 },
        context,
      );

      const hunks = bodyOf(made.patch)
        .join("\n")
        .split(/^(?=@@ )/m);

      let added = 0;
      let removed = 0;

      for (const hunk of hunks.filter((each) => each.startsWith("@@ "))) {
        const [header = "", ...rows] = hunk.replace(/\n$/, "").split("\n");
        const counts = /^@@ -\d+,(\d+) \+\d+,(\d+) @@$/.exec(header);

        expect(rows.filter((row) => row[0] !== "+").length).toEqual(
          Number(counts?.[1]),
        );
        expect(rows.filter((row) => row[0] !== "-").length).toEqual(
          Number(counts?.[2]),
        );

        added += rows.filter((row) => row[0] === "+").length;
        removed += rows.filter((row) => row[0] === "-").length;
      }

      expect(made.added).toEqual(added);
      expect(made.removed).toEqual(removed);
    },
  ),
);

const page = [
  "---",
  "title: Page",
  "---",
  "# Page",
  "",
  "Intro.",
  "",
  "### One",
  "",
  "First.",
  "",
  "### Two",
  "",
  "Second.",
  "",
].join("\n");

propTest(
  "a section starts at its own heading and ends before the next",
  property(gen.constantFrom("One", "### Two"), (heading) => {
    const change = changeOf(page, heading, "New text.");
    const name = heading.replace(/^#+ */, "");

    expect(page.split("\n")[change.line]).toEqual(`### ${name}`);
    expect(change.before.startsWith(`### ${name}`)).toEqual(true);
    expect(change.before.includes("\n### ")).toEqual(false);
    expect(change.after).toEqual(`### ${name}\n\nNew text.`);
  }),
);

test("with no heading it is the body after the title, and a page that isn't there yet is all added", () => {
  expect(changeOf(page, undefined, "Fresh.").before.split("\n")[0]).toEqual(
    "Intro.",
  );
  expect(changeOf(undefined, undefined, "Fresh.")).toEqual({
    before: "",
    after: "Fresh.",
    line: 0,
  });
  expect(changeOf(page, "Three", "Fresh.").before).toEqual("");
});
