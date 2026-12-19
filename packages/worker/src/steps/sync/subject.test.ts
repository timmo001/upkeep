/**
 * Commit subjects: examples from `pre-rebuild`, and as properties that a
 * subject lists each item once, sorted, whatever order or repetition the sync
 * reported them in, and names only items of its own kind.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { items, subject, type Change } from "./subject.ts";

const change = (
  item: string,
  kind: Change["change"],
  app = "/work/app",
): Change => ({
  app,
  path: `src/${item}.qml`,
  item,
  change: kind,
  reason: "x",
});

test("copies and carry-backs name their items", () => {
  const changes = [
    change("Button", "copied"),
    change("Card", "carried back"),
    change("Avatar", "copied"),
  ];

  expect(subject(changes, "copied")).toBe(
    "Sync Avatar, Button from groundwork",
  );
  expect(subject(changes, "carried back")).toBe(
    "Carry Card edits back from the apps",
  );
});

const name = gen.constantFrom("Card", "Avatar", "Button", "Chip", "Dialog");

const kind = gen.constantFrom<Change["change"]>(
  "copied",
  "carried back",
  "flagged",
);

const apps = gen.constantFrom("/a", "/b", "/c");

const changes = gen.array(
  gen
    .tuple(name, kind, apps)
    .map(([item, each, app]) => change(item, each, app)),
  { maxLength: 12 },
);

propTest(
  "a subject lists each item of its kind once, sorted",
  property(changes, (all) => {
    for (const each of ["copied", "carried back"] as const) {
      const listed = items(all, each);

      expect(listed).toEqual([...new Set(listed)].toSorted());
      expect(new Set(listed)).toEqual(
        new Set(
          all.filter((one) => one.change === each).map((one) => one.item),
        ),
      );
    }
  }),
);

propTest(
  "the order the sync reports changes in doesn't change the subject",
  property(changes, (all) => {
    for (const each of ["copied", "carried back"] as const)
      expect(subject(all.toReversed(), each)).toBe(subject(all, each));
  }),
);
