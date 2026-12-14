/** The rules that decide what stopping a worker removes, and how a worker is found and read. */
import { expect, test } from "bun:test";
import { stateOf } from "./Headless";
import { keepReason, targetOf, WorkerFailed } from "./Workers";

test("a worktree with anything not committed and pushed is kept", () => {
  expect(keepReason("", "")).toBeNull();
  expect(keepReason(" M src/index.ts\n", "")).toBe(
    "it has changes that aren't committed",
  );
  expect(keepReason("?? notes.md\n", "")).toBe(
    "it has changes that aren't committed",
  );
  expect(keepReason("", "abc1234 Add the thing\n")).toBe(
    "it has commits that aren't pushed",
  );
});

test("a target names exactly one of a session or a pane", () => {
  expect(targetOf({ session: "ses_1" })).toEqual({ session: "ses_1" });
  expect(targetOf({ pane: "upkeep-1a2b3c4d" })).toEqual({
    pane: "upkeep-1a2b3c4d",
    machine: null,
  });
  expect(targetOf({ pane: "w1:p2", machine: "other" })).toEqual({
    pane: "w1:p2",
    machine: "other",
  });
  expect(targetOf({})).toBeInstanceOf(WorkerFailed);
  expect(targetOf({ session: "ses_1", pane: "w1:p2" })).toBeInstanceOf(
    WorkerFailed,
  );
  // Headless workers only run here, so a machine with a session is a mistake
  expect(targetOf({ session: "ses_1", machine: "other" })).toBeInstanceOf(
    WorkerFailed,
  );
});

test("a headless worker waiting on an answer reads as blocked, even mid-turn", () => {
  expect(stateOf({ archived: false, active: true, waiting: true })).toBe(
    "blocked",
  );
  expect(stateOf({ archived: false, active: true, waiting: false })).toBe(
    "working",
  );
  expect(stateOf({ archived: false, active: false, waiting: false })).toBe(
    "idle",
  );
  expect(stateOf({ archived: true, active: false, waiting: false })).toBe(
    "gone",
  );
});
