/**
 * Tests how the Shepherd page counts a stack: GitHub's order and place,
 * merged pull requests below counted, over what Shepherd alone looks after.
 */
import type { Domain } from "@upkeep/api";
import { expect, test } from "bun:test";
import { placeIn, stacksOf } from "./shepherd-stacks.ts";

const pr = (
  number: number,
  branch: string,
  base: string,
  stack: Domain.ShepherdStackPlace | null,
): Domain.ShepherdPr => ({
  id: `pr-${number}`,
  repo: "me/docs",
  number,
  branch,
  title: null,
  setting: "standard",
  override: null,
  hours: null,
  state: "watching",
  stopped: null,
  heldBy: null,
  heldAt: null,
  theirs: false,
  confirm: false,
  session: null,
  exported: false,
  thread: null,
  machine: null,
  reportThread: null,
  head: null,
  base,
  stack,
  fork: null,
  forkWorker: null,
  attempts: 0,
  readMark: null,
  readAt: null,
  stale: false,
  lastEvent: null,
  waiting: 0,
  addedAt: 1,
  updatedAt: 1,
});

test("a GitHub stack keeps GitHub's order and place, merged ones below counted", () => {
  // Two merged below them, which Shepherd no longer has
  const top = pr(253, "data-cards", "cards", {
    number: 250,
    size: 5,
    position: 5,
  });

  const bottom = pr(251, "arrival", "main", {
    number: 250,
    size: 5,
    position: 3,
  });

  const middle = pr(252, "cards", "arrival", {
    number: 250,
    size: 5,
    position: 4,
  });

  const [stack, ...more] = stacksOf([top, bottom, middle]);

  expect(more).toHaveLength(0);
  expect(stack?.map((each) => each.number)).toEqual([251, 252, 253]);
  expect(placeIn(top, stack ?? [])).toBe("5 of 5");
  expect(placeIn(bottom, stack ?? [])).toBe("3 of 5");
});

test("without a GitHub stack, a line of bases is one, counted among them", () => {
  const lower = pr(1, "lower", "main", null);
  const upper = pr(2, "upper", "lower", null);
  const alone = pr(3, "alone", "main", null);

  const stacks = stacksOf([upper, alone, lower]);

  expect(stacks.map((stack) => stack.map((each) => each.number))).toEqual([
    [1, 2],
  ]);
  expect(placeIn(upper, stacks[0] ?? [])).toBe("2 of 2");
});
