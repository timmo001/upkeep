/** How the attention job reads GitHub's signals from what it finds. */
import { expect, test } from "bun:test";
import { requestFor } from "./attention";

const asked = (
  ...reviewers: ReadonlyArray<{ login?: string; combinedSlug?: string }>
) => ({
  totalCount: reviewers.length,
  nodes: reviewers.map((requestedReviewer) => ({ requestedReviewer })),
});

const others = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ login: `owner${index}` }));

const noTeams = new Set<string>();

test("a review asked of you and a couple of others is yours", () => {
  expect(
    requestFor(asked({ login: "You" }, ...others(2)), "you", noTeams),
  ).toBe("you");
});

test("a review asked of every code owner at once isn't yours", () => {
  // As on a docs pull request opened against the wrong branch: 43 at once
  expect(
    requestFor(asked({ login: "you" }, ...others(42)), "you", noTeams),
  ).toBe("mass");
});

test("a review request since withdrawn isn't yours", () => {
  expect(requestFor(asked(...others(2)), "you", noTeams)).toBeNull();
  expect(requestFor(asked(), "you", noTeams)).toBeNull();
});

test("a review asked of a team of yours is yours", () => {
  expect(
    requestFor(
      asked({ combinedSlug: "Some-Org/Frontend" }),
      "you",
      new Set(["some-org/frontend"]),
    ),
  ).toBe("you");
});

test("a search's word counts without your teams, unless it's a mass request", () => {
  expect(requestFor(asked(...others(3)), "you", noTeams, true)).toBe("you");
  expect(requestFor(asked(...others(30)), "you", noTeams, true)).toBe("mass");
});
