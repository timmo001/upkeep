/**
 * The push policy as properties: `hold` never pushes, and only a repository
 * in `pushFirst` does, whatever the case of its name.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { pushPolicy } from "./pushPolicy.ts";

const repos = gen.constantFrom("a/one", "a/two", "b/three", "B/Three");

propTest(
  "hold never pushes first",
  property(repos, gen.array(repos, { maxLength: 4 }), (repo, pushFirst) => {
    expect(pushPolicy({ repo, pushFirst, hold: true })).toBe("review-first");
  }),
);

propTest(
  "without hold, only a repository in pushFirst pushes first",
  property(repos, gen.array(repos, { maxLength: 4 }), (repo, pushFirst) => {
    const listed = pushFirst.some(
      (each) => each.toLowerCase() === repo.toLowerCase(),
    );

    expect(pushPolicy({ repo, pushFirst, hold: false })).toBe(
      listed ? "push-first" : "review-first",
    );
  }),
);
