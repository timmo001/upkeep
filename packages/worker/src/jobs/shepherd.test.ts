/** When the Shepherd pass marks a pull request's notifications read. */
import type { Domain } from "@upkeep/api";
import { expect, test } from "bun:test";
import { handled, hoursOf, offHours } from "./shepherd";

const pr = {
  id: "01PR",
  repo: "me/app",
  number: 7,
  branch: "tidy",
  title: null,
  setting: "standard",
  override: null,
  hours: null,
  state: "watching",
  stopped: null,
  theirs: false,
  confirm: false,
  session: null,
  exported: false,
  thread: null,
  machine: null,
  reportThread: null,
  head: null,
  base: "main",
  fork: null,
  forkWorker: null,
  attempts: 0,
  readMark: null,
  readAt: 100,
  stale: false,
  lastEvent: null,
  waiting: 0,
  addedAt: 1,
  updatedAt: 1,
} satisfies Domain.ShepherdPr;

const note = { at: 90, threads: ["1"] };

test("work sites keep working hours unless you choose otherwise, for a repository or a pull request", () => {
  const work = ["github.com/home-assistant"];
  const core = { ...pr, repo: "home-assistant/core" };

  const repo = (hours: Domain.ShepherdHours | null) => ({
    repo: "home-assistant/core",
    setting: "standard" as const,
    chosen: false,
    hours,
  });

  expect(hoursOf(core, [], work)).toBe("work");
  expect(hoursOf(pr, [], work)).toBe("any");
  // An exception for a repository, and a pull request's own over it
  expect(hoursOf(core, [repo("any")], work)).toBe("any");
  expect(hoursOf({ ...core, hours: "work" }, [repo("any")], work)).toBe("work");
  expect(hoursOf({ ...pr, hours: "work" }, [], work)).toBe("work");
});

test("only working hours wait, and only when the check says it isn't work time", () => {
  expect(offHours("work", false)).toBe(true);
  expect(offHours("work", true)).toBe(false);
  // Without a work-time check, nothing waits
  expect(offHours("work", null)).toBe(false);
  expect(offHours("any", false)).toBe(false);
});

test("notifications are read once Shepherd read past them with nothing left to fix", () => {
  expect(handled(pr, note)).toBe(true);

  // Something trusted still waits, or a fix is under way
  expect(handled({ ...pr, waiting: 1 }, note)).toBe(false);
  expect(handled({ ...pr, state: "fixing" }, note)).toBe(false);

  // A notification newer than its last read, or one never read in full
  expect(handled(pr, { ...note, at: 150 })).toBe(false);
  expect(handled({ ...pr, readAt: null }, note)).toBe(false);
});
