/** When the Shepherd pass clears a pull request's notifications. */
import type { Domain } from "@upkeep/api";
import { expect, test } from "bun:test";
import { handled, hoursOf, offHours, pullOf } from "./shepherd";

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
  base: "main",
  stack: null,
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

test("notifications are cleared once Shepherd read past them with nothing left to fix", () => {
  expect(handled(pr, note)).toBe(true);

  // Something trusted still waits, a fix is under way, or it's stopped
  expect(handled({ ...pr, waiting: 1 }, note)).toBe(false);
  expect(handled({ ...pr, state: "fixing" }, note)).toBe(false);
  expect(handled({ ...pr, state: "stopped" }, note)).toBe(false);

  // A notification newer than its last read, or one never read in full
  expect(handled(pr, { ...note, at: 150 })).toBe(false);
  expect(handled({ ...pr, readAt: null }, note)).toBe(false);
});

test("a workflow run's notification belongs to the pull request from its branch", () => {
  const thread = (type: string, title: string, url: string | null = null) => ({
    id: "1",
    unread: true,
    updated_at: "2026-12-07T09:00:00Z",
    last_read_at: null,
    subject: { title, type, url },
    repository: { full_name: "Me/App" },
  });

  expect(
    pullOf(thread("CheckSuite", "CI workflow run failed for tidy branch"), [
      pr,
    ]),
  ).toBe("me/app#7");
  expect(
    pullOf(
      thread(
        "PullRequest",
        "Tidy",
        "https://api.github.com/repos/me/app/pulls/7",
      ),
      [],
    ),
  ).toBe("me/app#7");
  // Another branch, or one still waiting for its pull request
  expect(
    pullOf(thread("CheckSuite", "CI workflow run failed for main branch"), [
      pr,
    ]),
  ).toBeUndefined();
  expect(
    pullOf(thread("CheckSuite", "CI workflow run failed for tidy branch"), [
      { ...pr, number: null },
    ]),
  ).toBeUndefined();
});
