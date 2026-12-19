/**
 * The stage rules as properties: any stage list and flow is accepted exactly
 * when the stages are unique, in order and agree with the flow, and advancing
 * from any position reaches review within the work's stages and never goes
 * back.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { RepoSlug, RunId } from "@upkeep/api/ids";
import { type Flow, Link, type Stage } from "@upkeep/api/work/Schema";
import {
  advanced,
  offendingStage,
  type Position,
  rank,
  sameLink,
} from "./stages.ts";

const stage = gen.constantFrom<Stage>("research", "spec", "build", "review");

const stages = gen.array(stage, { minLength: 0, maxLength: 6 });

const flow = gen.record({
  research: gen.constantFrom<Flow["research"]>("full", "light", "none"),
  agents: gen.constantFrom<Flow["agents"]>("separate", "one"),
  review: gen.bool(),
  push: gen.constantFrom<Flow["push"]>("push", "commit-only"),
});

/** A valid stage list: a subset of the four, in order. */
const subset = gen
  .tuple(gen.bool(), gen.bool(), gen.bool(), gen.bool())
  .map((included) =>
    (["research", "spec", "build", "review"] as const).filter(
      (_name, index) => included[index],
    ),
  );

const state = gen.constantFrom<Position["state"]>(
  "backlog",
  "todo",
  "in-progress",
  "review",
);

propTest(
  "stages are accepted exactly when unique, in order and agreeing with the flow",
  property(stages, flow, (list, skip) => {
    const ordered = list.every(
      (name, index) =>
        index === 0 || rank(list[index - 1] ?? name) < rank(name),
    );

    const agrees =
      !(skip.research === "none" && list.includes("research")) &&
      !(!skip.review && list.includes("review"));

    const offending = offendingStage(list, skip);

    expect(offending === undefined).toBe(ordered && agrees);

    if (offending !== undefined) expect(list).toContain(offending);
  }),
);

propTest(
  "advancing from any position reaches review within the stages and never goes back",
  property(subset, state, gen.int({ min: 0, max: 4 }), (list, from, at) => {
    const start: Position = {
      stage: list[at],
      state: list[at] === undefined ? "review" : from,
    };

    let position = start;
    let steps = 0;

    while (position.stage !== undefined) {
      const before = position.stage;

      position = advanced(list, position);
      steps += 1;

      if (position.stage !== undefined) {
        expect(rank(position.stage)).toBeGreaterThan(rank(before));
        expect(list).toContain(position.stage);
      }

      expect(steps).toBeLessThanOrEqual(list.length);
    }

    expect(position.state).toBe("review");
    expect(advanced(list, position)).toEqual({
      stage: undefined,
      state: "review",
    });
  }),
);

propTest(
  "moving stage takes backlog and todo work to in progress, and no other state changes",
  property(subset, state, (list, from) => {
    const first = list[0];

    if (first === undefined) return;

    const moved = advanced(list, { stage: first, state: from }, first);

    expect(moved.stage).toBe(first);
    expect(moved.state).toBe(
      from === "backlog" || from === "todo" ? "in-progress" : from,
    );
  }),
);

const link = gen.constantFrom<Link>(
  Link.cases.Run.make({ run: RunId.make("run_1") }),
  Link.cases.Url.make({ url: "a" }),
  Link.cases.Url.make({ url: "a", title: "t" }),
  Link.cases.Url.make({ url: "b" }),
  Link.cases.Issue.make({ repo: RepoSlug.make("a/b"), number: 1 }),
  Link.cases.PullRequest.make({ repo: RepoSlug.make("a/b"), number: 1 }),
);

propTest(
  "two links are the same only when their tag and fields are all equal",
  property(link, link, (a, b) => {
    expect(sameLink(a, b)).toBe(JSON.stringify(a) === JSON.stringify(b));
  }),
);
