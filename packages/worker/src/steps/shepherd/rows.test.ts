/**
 * Where a Shepherd fix lands, as properties: the agent's row is never made
 * looser, a big or sensitive fix is held to its floor row under every setting,
 * a row nobody named counts as the strictest, the table reads the same for
 * every setting, and the numstat of a fix's own commits sums to its size.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import type { ShepherdSetting } from "@upkeep/api/github/Schema";
import {
  baseMergeRow,
  decide,
  floorRows,
  outcomeRank,
  rowNamed,
  shepherdRows,
  sizeIn,
  tableFor,
  unknownRow,
} from "./rows.ts";

const setting = gen.constantFrom<ShepherdSetting>(
  "strict",
  "standard",
  "light",
  "hands-off",
);

const row = gen.constantFrom(...shepherdRows.map((each) => each.row));

const file = gen.constantFrom(
  "src/a.ts",
  "src/b.ts",
  "docs/readme.md",
  "src/translations/en.json",
  "src/types/index.d.ts",
  "config/app.yaml",
  "package.json",
);

const size = gen.record({
  lines: gen.int({ min: 0, max: 200 }),
  files: gen.array(file, { maxLength: 5 }),
});

const rank = (name: string, which: ShepherdSetting) =>
  outcomeRank[rowNamed(name)?.outcomes[which] ?? "ask"];

propTest(
  "the agent's row is never made looser, only held to a stricter one",
  property(setting, row, size, (which, picked, fix, cx) => {
    const decided = decide(which, picked, fix);

    cx.collect(decided.raised ? "raised" : "kept");

    expect(rank(decided.row, which)).toBeGreaterThanOrEqual(
      rank(picked, which),
    );
    expect(decided.raised).toBe(decided.row !== picked);
  }),
);

propTest(
  "a fix over the floor is never looser than the floor's row, whatever the agent said",
  property(setting, row, size, (which, picked, fix) => {
    const decided = decide(which, picked, fix);

    for (const floor of floorRows(fix))
      expect(rank(decided.row, which)).toBeGreaterThanOrEqual(
        rank(floor, which),
      );
  }),
);

propTest(
  "a row that isn't in the table counts as the one that should be separate",
  property(
    setting,
    gen.option(gen.string({ maxLength: 12 }), { nil: null }),
    size,
    (which, said, fix) => {
      const named = said !== null && rowNamed(said) !== undefined;

      if (named) return;

      const decided = decide(which, said, fix);

      expect(rank(decided.row, which)).toBeGreaterThanOrEqual(
        rank(unknownRow, which),
      );
    },
  ),
);

propTest(
  "a row is found by its words whatever the case or spacing around them",
  property(row, gen.bool(), (name, upper) => {
    const written = upper ? name.toUpperCase() : name.toLowerCase();

    expect(rowNamed(`  ${written} `)?.row).toBe(name);
  }),
);

test("no setting is stricter than a stricter one on any row", () => {
  const order = ["strict", "standard", "light", "hands-off"] as const;

  for (const each of shepherdRows)
    for (let index = 1; index < order.length; index += 1) {
      const tighter = order[index - 1] ?? "strict";
      const looser = order[index] ?? "hands-off";

      expect(outcomeRank[each.outcomes[looser]]).toBeLessThanOrEqual(
        outcomeRank[each.outcomes[tighter]],
      );
    }
});

test("the table lists every row once under the setting it is read for", () => {
  const lines = tableFor("standard").split("\n");

  expect(lines).toHaveLength(shepherdRows.length + 2);
  expect(lines[0]).toContain("standard");

  for (const each of shepherdRows)
    expect(lines).toContain(`| ${each.row} | ${each.outcomes.standard} |`);
});

test("the agent's row stands when the rules don't hold the fix stricter", () => {
  expect(
    decide("standard", "Small fix for a Copilot comment", {
      lines: 4,
      files: ["src/a.ts"],
    }),
  ).toEqual({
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

  expect(
    decide("hands-off", "Made it better", { lines: 4, files: [] }),
  ).toEqual({
    row: "Something that should be separate",
    outcome: "follow-up",
    raised: false,
  });
});

test("a clean base merge ships under every setting", () => {
  for (const which of ["strict", "standard", "light", "hands-off"] as const)
    expect(decide(which, baseMergeRow, { lines: 0, files: [] }).outcome).toBe(
      "ship",
    );
});

propTest(
  "the size of a fix is its lines summed over each file once",
  property(
    gen.array(
      gen.record({
        added: gen.int({ min: 0, max: 40 }),
        removed: gen.int({ min: 0, max: 40 }),
        file,
      }),
      { maxLength: 8 },
    ),
    (changes, cx) => {
      cx.collect(changes.length === 0 ? "empty" : "changes");

      const numstat = changes
        .map((each) => `${each.added}\t${each.removed}\t${each.file}`)
        .join("\n");

      const measured = sizeIn(numstat);

      expect(measured.lines).toBe(
        changes.reduce((sum, each) => sum + each.added + each.removed, 0),
      );
      expect([...measured.files].sort()).toEqual(
        [...new Set(changes.map((each) => each.file))].sort(),
      );
    },
  ),
);

test("a binary file counts as a file and no lines", () => {
  expect(sizeIn("-\t-\timage.png\n2\t1\tsrc/a.ts")).toEqual({
    lines: 3,
    files: ["image.png", "src/a.ts"],
  });
});
