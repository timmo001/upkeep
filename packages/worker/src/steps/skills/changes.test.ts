/**
 * What the skills step makes of `skill-maintenance`'s reports, lifted from
 * the old skill-changes job: a clean import lands by itself, one with local
 * edits goes to an agent to merge, a tool release moves its imports and the
 * skills reviewed against it together, and nothing the step doesn't know is
 * ever dropped. Properties check that every skill reported ends up in
 * exactly one finding.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import {
  plan,
  releaseGroups,
  subjectOf,
  type ReviewItem,
  type UpdateItem,
} from "./changes.ts";

const update = (over: Partial<UpdateItem> & { name: string }): UpdateItem => ({
  state: "update-available",
  origin: "https://github.com/owner/tool/tree/main/skills/x",
  storedSha: "1111111aaaa",
  upstreamSha: "2222222bbbb",
  localEdits: [],
  ...over,
});

const review = (over: Partial<ReviewItem> & { skill: string }): ReviewItem => ({
  repo: "owner/tool",
  state: "needs-review",
  reviewed: "v1",
  latest: "v2",
  ...over,
});

test("a clean import lands by itself, and a SHA-only one says so", () => {
  const planned = plan(
    [
      update({ name: "a" }),
      update({ name: "b", state: "up-to-date" }),
      update({ name: "c", state: "up-to-date", upstreamSha: "1111111aaaa" }),
    ],
    [],
  );

  expect(
    planned.map((each) => [
      each.data.kind,
      each.data.skills,
      each.data.shaOnly,
    ]),
  ).toEqual([
    ["import", ["a"], false],
    ["import", ["b"], true],
  ]);
});

test("an import with local edits, or one that needs a look, goes to an agent", () => {
  const planned = plan(
    [
      update({ name: "m", state: "manual-review", localEdits: ["SKILL.md"] }),
      update({ name: "e", state: "error", reason: "no upstream" }),
    ],
    [],
  );

  expect(planned.map((each) => [each.data.kind, each.data.work])).toEqual([
    ["review", "merge"],
    ["review", "review"],
  ]);
  expect(planned[0]?.data.reason).toContain("local edits to SKILL.md");
  expect(planned[1]?.data.reason).toContain("no upstream");
});

test("a release moves its imports and the skills reviewed against it together", () => {
  const planned = plan(
    [
      update({ name: "a", release: "v2" }),
      update({ name: "b", release: "v2" }),
    ],
    [review({ skill: "c" }), review({ skill: "fine", state: "up-to-date" })],
  );

  expect(planned).toHaveLength(1);
  expect(planned[0]?.key).toBe("skills:review:owner/tool v2");
  expect(planned[0]?.data).toMatchObject({
    kind: "review",
    work: "release",
    skills: ["a", "b", "c"],
  });
});

test("a release with only clean imports lands them one by one", () => {
  const planned = plan(
    [
      update({ name: "a", release: "v2" }),
      update({ name: "b", release: "v2" }),
    ],
    [],
  );

  expect(planned.map((each) => each.data.kind)).toEqual(["import", "import"]);
});

test("a review whose releases couldn't be read says so", () => {
  const planned = plan(
    [],
    [
      review({
        skill: "z",
        state: "error",
        latest: null,
        reason: "rate limited",
      }),
    ],
  );

  expect(planned[0]?.data.reason).toContain(
    "couldn't read owner/tool's releases",
  );
});

test("groups match a repository by name, whatever its case", () => {
  const groups = releaseGroups(
    [
      update({
        name: "a",
        release: "v2",
        origin: "https://github.com/Owner/Tool/x",
      }),
    ],
    [review({ skill: "b" })],
  );

  expect(groups).toHaveLength(1);
  expect(groups[0]?.reviews).toHaveLength(1);
});

test("a commit subject names the skills while it fits, else counts them", () => {
  expect(subjectOf(["a"], true)).toBe("[SHA-only] Update a");
  expect(subjectOf(["a"], false)).toBe("Update skill: a");
  expect(subjectOf(["a", "b"], false)).toBe("Update skills: a, b");
  expect(
    subjectOf(
      Array.from({ length: 30 }, (_, i) => `skill-${i}`),
      false,
    ),
  ).toBe("Update 30 skills");
});

const state = gen.constantFrom(
  "update-available",
  "up-to-date",
  "manual-review",
  "error",
);

const slot = gen.record({
  state,
  edits: gen.bool(),
  moved: gen.bool(),
  release: gen.constantFrom(undefined, "v2", "v3"),
  reviewState: gen.constantFrom("up-to-date", "needs-review", "error"),
  reviewed: gen.bool(),
});

propTest(
  "every skill that isn't up to date appears in exactly one finding, and keys are unique",
  property(gen.array(slot, { maxLength: 6 }), (slots) => {
    const updates = slots.map((each, index) =>
      update({
        name: `u${index}`,
        state: each.state,
        localEdits: each.edits ? ["SKILL.md"] : [],
        upstreamSha: each.moved ? "2222222bbbb" : "1111111aaaa",
        ...(each.release !== undefined && { release: each.release }),
      }),
    );

    const reviews = slots.flatMap((each, index) =>
      each.reviewed
        ? [review({ skill: `r${index}`, state: each.reviewState })]
        : [],
    );

    const planned = plan(updates, reviews);

    const keys = planned.map((each) => each.key);

    expect(new Set(keys).size).toBe(keys.length);

    const covered = planned.flatMap((each) => each.data.skills);

    expect(new Set(covered).size).toBe(covered.length);

    for (const item of updates) {
      const needed =
        item.state !== "up-to-date" ||
        (item.localEdits.length === 0 && item.upstreamSha !== item.storedSha);

      expect(covered.includes(item.name)).toBe(needed);
    }

    for (const item of reviews)
      expect(covered.includes(item.skill)).toBe(item.state !== "up-to-date");

    for (const each of planned)
      if (each.data.kind === "import") expect(each.data.skills).toHaveLength(1);
  }),
);
