/**
 * Properties of the diff the Review sheet draws: with enough context the
 * patch holds both sides exactly, every hunk's header counts its own lines,
 * and a change that changes nothing draws nothing.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { rewrite as serverRewrite, sectionOf } from "@upkeep/api/wiki/rewrite";
import { apply, chainOf, land, unified, wholePage } from "./diff.ts";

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

const pageWords = [
  "---",
  "title: Page",
  "# Page",
  "",
  "Intro.",
  "### One",
  "### Two",
  "## Other",
  "## Decisions",
  "Text.",
  "```",
  "### Not a heading",
];

const rows = [
  { kind: "decision", heading: "One", text: "First." },
  { kind: "decision", heading: "One", text: "Second." },
  { kind: "fix", heading: "### Two", text: "\nTwo, again.\n" },
  { kind: "fix", heading: "Three", text: "- a\n- b" },
  { kind: "fix", heading: "Four", text: "- c", section: "Other" },
  { kind: "decision", heading: "Five", text: "Chosen." },
  { kind: "decision", heading: undefined, text: "The body." },
  { kind: "new-page", heading: "Ignored", text: "# Fresh\n\nWhole." },
  { kind: "new-page", heading: undefined, text: "# Fresh\n" },
  { kind: "fix", heading: "Three", text: "" },
];

/** What the server's own `Wiki.land` writes for one proposal: `wiki/Sql.ts`, with `rewrite` from `@upkeep/api/wiki/rewrite`. */
const landed = (current: string, row: (typeof rows)[number]) =>
  row.kind === "new-page"
    ? row.text.endsWith("\n")
      ? row.text
      : `${row.text}\n`
    : serverRewrite(current, row.heading, row.text, sectionOf(row));

propTest(
  "the preview is the page the server writes landing the same proposals in order, and each one finds the page the last left",
  property(
    gen.array(gen.constantFrom(...pageWords), { minLength: 0, maxLength: 14 }),
    gen.array(gen.int({ min: 0, max: rows.length - 1 }), {
      minLength: 0,
      maxLength: 8,
    }),
    (lines, picked) => {
      const start = lines.join("\n");

      const chosen = picked.flatMap((at, index) => {
        const row = rows[at];

        return row === undefined ? [] : [{ ...row, id: `p${index}` }];
      });

      const { before, after } = chainOf(start, chosen);
      let current = start;

      for (const row of chosen) {
        expect(before.get(row.id)).toEqual(current);
        current = landed(current, row);
      }

      expect(after).toEqual(current);
      expect(land(start, chosen)).toEqual(current);
    },
  ),
);

test("changes to the same entry keep only the last, and a new page is the text whole", () => {
  const page = ["# Page", "", "### One", "", "Old.", ""].join("\n");

  const after = land(page, [
    { kind: "decision", heading: "One", text: "First." },
    { kind: "decision", heading: "One", text: "Second." },
  ]);

  expect(after).toEqual(
    ["# Page", "", "### One", "", "Second.", ""].join("\n"),
  );

  expect(
    land("", [{ kind: "new-page", heading: "Ignored", text: "# Fresh" }]),
  ).toEqual("# Fresh\n");
});

test("a page that isn't there yet is all added", () => {
  const { patch, added, removed } = unified(
    "page.md",
    wholePage("", apply("", { kind: "new-page", text: "# Fresh\n\nWhole." })),
  );

  expect(removed).toEqual(0);
  expect(added).toEqual(3);
  expect(patch.split("\n")).toContain("+# Fresh");
});
