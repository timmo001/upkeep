/**
 * Properties of how a batch's proposals relate on a page: each lands in
 * exactly one cluster, a cluster's members keep their landing order, changes
 * that replace the same entry share one while a change that replaces the whole
 * page takes in every one before it, and a line says what a change is without
 * its `Kind:` metadata.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { clustersOf, pagesOf, summaryOf, type Placed } from "./proposals.ts";

const options: ReadonlyArray<Omit<Placed, "id">> = [
  { path: "a", kind: "decision", heading: "One", text: "x" },
  { path: "a", kind: "decision", heading: "### One", text: "y" },
  { path: "a", kind: "fix", heading: "Two", text: "z" },
  { path: "a", kind: "decision", heading: undefined, text: "body" },
  { path: "a", kind: "new-page", heading: "Ignored", text: "# Page" },
];

const batch = gen.array(gen.int({ min: 0, max: options.length - 1 }), {
  minLength: 0,
  maxLength: 10,
});

const placed = (picked: ReadonlyArray<number>): ReadonlyArray<Placed> =>
  picked.flatMap((at, index) => {
    const option = options[at];

    return option === undefined ? [] : [{ ...option, id: `p${index}` }];
  });

propTest(
  "every proposal is in one cluster, each cluster in landing order",
  property(batch, (picked) => {
    const rows = placed(picked);
    const clusters = clustersOf(rows);
    const ids = clusters.flatMap((each) => each.proposals.map(({ id }) => id));

    expect(ids.toSorted()).toEqual(rows.map(({ id }) => id).toSorted());

    for (const cluster of clusters) {
      const numbers = cluster.proposals.map(({ id }) => Number(id.slice(1)));

      expect(numbers).toEqual(numbers.toSorted((a, b) => a - b));
    }
  }),
);

propTest(
  "what one cluster holds replaces the same entry, or the whole page",
  property(batch, (picked) => {
    for (const cluster of clustersOf(placed(picked))) {
      const entries = new Set(
        cluster.proposals.map((each) =>
          each.kind === "new-page" || each.heading === undefined
            ? ""
            : each.heading.replace(/^#+[ \t]*/, "").trim(),
        ),
      );

      // Only a whole-page change joins different entries, and it is the last
      if (entries.size > 1) {
        expect(cluster.key).toEqual("");
        expect(entries.has("")).toEqual(true);
      } else expect([...entries][0]).toEqual(cluster.key);
    }
  }),
);

propTest(
  "when everything in a batch replaces one entry it is one cluster, so approving it all keeps only the last",
  property(gen.int({ min: 1, max: 12 }), (count) => {
    const rows: ReadonlyArray<Placed> = Array.from(
      { length: count },
      (_, i) => ({
        id: `p${i}`,
        path: "a",
        kind: "decision",
        heading: "Standing notes",
        text: String(i),
      }),
    );

    const clusters = clustersOf(rows);

    expect(clusters.length).toEqual(1);
    expect(clusters[0]?.proposals.length).toEqual(count);
  }),
);

test("pages come up in the order each is first named, with their proposals in order", () => {
  const rows: ReadonlyArray<Placed> = [
    { id: "1", path: "b", kind: "fix", text: "" },
    { id: "2", path: "a", kind: "fix", text: "" },
    { id: "3", path: "b", kind: "fix", text: "" },
  ];

  expect(
    pagesOf(rows).map(([path, group]) => [path, group.map(({ id }) => id)]),
  ).toEqual([
    ["b", ["1", "3"]],
    ["a", ["2"]],
  ]);
});

test("a change is told by its first line that says something", () => {
  expect(
    summaryOf(
      "Kind: decision\n\n  \n- Use `git push` after committing.\nMore.",
    ),
  ).toEqual("Use `git push` after committing.");
  expect(summaryOf("kind : fix\n")).toEqual("");
  expect(summaryOf("## Heading\nbody")).toEqual("Heading");
  expect(summaryOf("a".repeat(300), 20)).toHaveLength(20);
});
