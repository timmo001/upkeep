/**
 * Property tests of the `daily-summary` gathering: a day with no notable
 * entry, answered decision or push finds nothing, and the findings of any
 * other day come in order, what happened unasked before what he asked for,
 * behaviour on top of each.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { RepoSlug, Sha } from "@upkeep/api/ids";
import { Output } from "@upkeep/api/steps";
import { expect, test } from "bun:test";
import {
  type Answered,
  arrange,
  type Day,
  gather,
  important,
  type Item,
  kindOf,
  type Row,
} from "./important.ts";

const push = Output.cases.Push.make({
  repo: RepoSlug.make("timmo001/upkeep"),
  branch: "main",
  sha: Sha.make("d".repeat(40)),
});

const report = Output.cases.Report.make({
  id: "catch-up:home-assistant:2026-12-19",
  title: "Catch-up",
  markdown: "",
  link: "https://files.example/catch-up",
});

const texts = [
  "Bumped effect to 4.2.1",
  "Fixed the lease lapse",
  "Breaking change: runs queue renamed",
  "Wiki landed a decision",
  "Checked the suite",
] as const;

const row = gen
  .tuple(
    gen.int({ min: 1, max: 999 }),
    gen.constantFrom("run", "work", "wiki", "check", "session"),
    gen.constantFrom(...texts),
    gen.constantFrom<ReadonlyArray<Output>>(
      [],
      [push],
      [report],
      [push, report],
    ),
  )
  .map(([id, kind, text, outputs]): Row => ({
    id: `row_${id}`,
    kind,
    text,
    level: "info",
    outputs,
  }));

const answer = gen.int({ min: 1, max: 999 }).map((id): Answered => ({
  id: `held_${id}`,
  title: `Decision ${id}`,
  choice: "yes",
}));

const day = (
  notable: ReadonlyArray<Row>,
  answered: ReadonlyArray<Answered>,
): Day => ({
  day: "2026-12-19",
  notable,
  answered,
});

propTest(
  "a day with no notable entry, answered decision or push finds nothing",
  property(gen.array(gen.constantFrom("a", "b"), { maxLength: 3 }), () => {
    expect(important(day([], []))).toBe(false);
    expect(gather(day([], []))).toEqual([]);
  }),
);

propTest(
  "any notable entry, answered decision or push makes a day worth a summary with findings",
  property(
    gen.array(row, { maxLength: 5 }),
    gen.array(answer, { maxLength: 3 }),
    (rows, answered, cx) => {
      const found = gather(day(rows, answered));

      cx.collect(rows.length + answered.length === 0 ? "empty" : "busy");

      expect(important(day(rows, answered))).toBe(
        rows.length + answered.length > 0,
      );
      expect(found.length > 0).toBe(rows.length + answered.length > 0);
    },
  ),
);

propTest(
  "unasked findings come before asked ones, behaviour first in each",
  property(
    gen.array(row, { maxLength: 6 }),
    gen.array(answer, { maxLength: 3 }),
    (rows, answered) => {
      const found = gather(day(rows, answered));

      const firstAsked = found.findIndex((item) => item.section === "asked");

      if (firstAsked >= 0)
        expect(
          found.slice(firstAsked).every((item) => item.section === "asked"),
        ).toBe(true);

      for (const section of ["unasked", "asked"] as const) {
        const kinds = found
          .filter((item) => item.section === section)
          .map((item) => item.kind);

        const behaviours = kinds.filter((kind) => kind === "behaviour").length;

        expect(
          kinds.slice(0, behaviours).every((kind) => kind === "behaviour"),
        ).toBe(true);
      }
    },
  ),
);

propTest(
  "arranging keeps every item once",
  property(gen.array(row, { maxLength: 6 }), (rows) => {
    const items = gather(day(rows, []));

    expect(
      arrange(items)
        .map((item: Item) => item.key)
        .toSorted(),
    ).toEqual(items.map((item) => item.key).toSorted());
  }),
);

test("a catch-up edition becomes one finding pointing at its report", () => {
  const found = gather(
    day(
      [
        {
          id: "r",
          kind: "run",
          text: "Catch-up done",
          level: "info",
          outputs: [report],
        },
      ],
      [],
    ),
  );

  expect(found).toHaveLength(1);
  expect(found[0]?.kind).toBe("catch-up");
  expect(found[0]?.data).toEqual({
    report: report.id,
    link: "https://files.example/catch-up",
  });
});

test("changes are told apart by what a row says", () => {
  expect(
    kindOf({ text: "Bumped effect", change: undefined, automation: undefined }),
  ).toBe("patch");
  expect(
    kindOf({ text: "Fixed it", change: "behaviour", automation: undefined }),
  ).toBe("behaviour");
  expect(
    kindOf({ text: "Fixed it", change: undefined, automation: "deps" }),
  ).toBe("patch");
  expect(
    kindOf({ text: "Fixed it", change: undefined, automation: undefined }),
  ).toBe("fix");
});
