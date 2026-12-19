/**
 * What counts as a pin move: an update that changes only the files inside
 * the tool's `pins` is one, a change anywhere else makes it a review, and
 * `tooling.yml` is drift's own to write so never counts. Also how the
 * changed files are read from `git status`.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import {
  changedFiles,
  classify,
  decodePin,
  encodePin,
  needsReview,
  outsidePins,
  pinsOf,
} from "./pins.ts";

test("only files outside the pins need a review", () => {
  const pins = ["tooling.yml"];

  expect(outsidePins(["tooling.yml"], pins)).toEqual([]);
  expect(outsidePins(["tooling.yml", "tooling/gh/help.txt"], pins)).toEqual([
    "tooling/gh/help.txt",
  ]);
});

test("a tool with no pins may change tooling.yml alone", () => {
  expect(pinsOf({})).toEqual(["tooling.yml"]);
  expect(pinsOf({ pins: ["tooling/**"] })).toEqual(["tooling/**"]);
  expect(classify(["tooling/a.txt"], ["tooling/**"])).toBe("pin");
  expect(classify([".github/workflows/ci.yml"], ["tooling/**"])).toBe("review");
  expect(classify(["tooling/.hidden"], ["tooling/**"])).toBe("pin");
});

test("changed files are read from a null separated porcelain status, renames counting both paths", () => {
  expect(
    changedFiles(
      " M tooling.yml\0?? tooling/new.txt\0R  new/name.txt\0old/name.txt\0",
    ),
  ).toEqual(["tooling.yml", "tooling/new.txt", "new/name.txt", "old/name.txt"]);
  expect(changedFiles("")).toEqual([]);
});

test("a review says what moved, how to land it and where the notes are", () => {
  const text = needsReview(
    { tool: "cli/cli", from: "v1", to: "v2", update: "mise run x" },
    ["src/a.ts"],
  );

  expect(text).toContain("cli/cli moved from v1 to v2");
  expect(text).toContain("its update changed src/a.ts");
  expect(text).toContain("run `mise run x v2`");
  expect(text).toContain("https://github.com/cli/cli/compare/v1...v2");
  expect(needsReview({ tool: "cli/cli", from: "v1", to: "v2" }, [])).toContain(
    "depends on its behaviour",
  );
});

test("finding data survives the round trip and refuses what isn't a pin", () => {
  const data = {
    tool: "cli/cli",
    from: "v1",
    to: "v2",
    pins: ["tooling.yml"],
    reason: "checks",
    why: "lint failed",
    ref: "upkeep/drift/cli",
  } as const;

  expect(decodePin(encodePin(data))._tag).toBe("Some");
  expect(decodePin({ tool: "cli/cli" })._tag).toBe("None");
  expect(decodePin({ ...data, reason: "other" })._tag).toBe("None");
});

const file = gen.constantFrom(
  "tooling.yml",
  "tooling/a.txt",
  "tooling/deep/b.txt",
  "src/a.ts",
  ".github/workflows/ci.yml",
  "README.md",
);

const pinSets = gen.constantFrom(
  ["tooling.yml"],
  ["tooling/**"],
  ["tooling/**", "README.md"],
);

propTest(
  "a pin move is exactly a change with nothing outside the pins",
  property(gen.array(file, { maxLength: 5 }), pinSets, (changed, pins) => {
    const outside = outsidePins(changed, pins);

    expect(classify(changed, pins)).toBe(
      outside.length === 0 ? "pin" : "review",
    );

    for (const each of outside) {
      expect(changed.some((file) => file === each)).toBe(true);
      expect(each).not.toBe("tooling.yml");
    }

    // Adding what the pins cover never turns a pin move into a review
    if (outside.length === 0)
      expect(classify([...changed, "tooling.yml"], pins)).toBe("pin");
  }),
);
