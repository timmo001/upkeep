/**
 * What a change does to a page's decisions, as properties over pages of
 * decisions whose owners and words change: the user's are overturned exactly
 * when they're missing, no longer theirs or worded differently, claimed
 * exactly when a heading becomes theirs, and spacing alone changes nothing.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { claimed, decisionChange, overturned, waits } from "./overturn.ts";

const headings = ["Alpha", "Beta", "Gamma", "Delta"] as const;

const owners = ["user", "agent", "gone", "fact"] as const;

const entry = gen.record({
  owner: gen.constantFrom(...owners),
  says: gen.constantFrom("One way", "Another way"),
  spaced: gen.bool(),
});

/** One entry for each heading, in order; `gone` leaves its heading out. */
const page = gen.tuple(entry, entry, entry, entry);

type Made = readonly [
  Entry: { owner: (typeof owners)[number]; says: string; spaced: boolean },
  ...Array<{ owner: (typeof owners)[number]; says: string; spaced: boolean }>,
];

const kinds = {
  user: "design decision, set by the user",
  agent: "design decision, proposed by an agent",
  fact: "fact",
} as const;

const pageOf = (made: Made) =>
  [
    "# Page",
    "",
    ...made.flatMap(({ owner, says, spaced }, at) =>
      owner === "gone"
        ? []
        : [
            `### ${headings[at]}`,
            "",
            `Kind: ${kinds[owner]}`,
            spaced ? `Says:  ${says.replace(" ", "\n")}` : `Says: ${says}`,
            "",
          ],
    ),
  ].join("\n");

const paired = (before: Made, after: Made) =>
  before.map((was, at) => ({
    heading: headings[at] ?? "",
    was,
    now: after[at] ?? was,
  }));

propTest(
  "a decision of the user's is overturned exactly when it's missing, no longer theirs or worded differently",
  property(page, page, (before, after, cx) => {
    const expected = paired(before, after)
      .filter(
        ({ was, now }) =>
          was.owner === "user" &&
          (now.owner !== "user" || now.says !== was.says),
      )
      .map(({ heading }) => heading);

    cx.collect(expected.length === 0 ? "kept" : "overturned");

    expect(
      overturned(pageOf(before), pageOf(after)).map((each) => each.heading),
    ).toEqual(expected);
  }),
);

propTest(
  "a decision is claimed exactly when its heading becomes the user's",
  property(page, page, (before, after) => {
    const expected = paired(before, after)
      .filter(({ was, now }) => was.owner !== "user" && now.owner === "user")
      .map(({ heading }) => heading);

    expect(
      claimed(pageOf(before), pageOf(after)).map((each) => each.heading),
    ).toEqual(expected);
  }),
);

propTest(
  "a change waits exactly when it overturns or claims a decision of the user's, or changes an automation page",
  property(page, page, (before, after) => {
    const touched = paired(before, after).some(
      ({ was, now }) =>
        (was.owner === "user" || now.owner === "user") &&
        (was.owner !== now.owner || was.says !== now.says),
    );

    expect(waits("notes/page", pageOf(before), pageOf(after))).toBe(touched);
    expect(waits("automations/page", pageOf(before), pageOf(after))).toBe(true);
  }),
);

propTest(
  "a change to the decisions names each heading added, changed or removed, and none for spacing alone",
  property(page, page, (before, after) => {
    const decides = (owner: string) => owner === "user" || owner === "agent";

    const expected = paired(before, after)
      .filter(
        ({ was, now }) =>
          (decides(was.owner) || decides(now.owner)) &&
          (was.owner !== now.owner || was.says !== now.says),
      )
      .map(({ heading }) => heading);

    const found = decisionChange(pageOf(before), pageOf(after));

    expect((found?.headings ?? []).toSorted()).toEqual(expected.toSorted());
    expect(found?.his ?? false).toBe(
      paired(before, after).some(
        ({ was, now }) =>
          (was.owner === "user" || now.owner === "user") &&
          (was.owner !== now.owner || was.says !== now.says),
      ),
    );
  }),
);
