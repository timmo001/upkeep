/** Which checks count on a pull request, and what on it Shepherd looks at. */
import { expect, test } from "bun:test";
import { Effect } from "effect";
import {
  emptyCopilotReview,
  eventsOf,
  type Full,
  latestChecks,
} from "./PullRequests";

test("Copilot's summary with no open issues has nothing to fix", () => {
  const review = (login: string, body: string) => ({
    author: { login },
    state: "COMMENTED",
    body,
  });

  expect(
    emptyCopilotReview(
      review(
        "copilot-pull-request-reviewer[bot]",
        "### 🔵 Needs a closer look\n\nHuman review is needed.\n\n**No open issues** 🎉",
      ),
    ),
  ).toBe(true);
  expect(
    emptyCopilotReview(
      review(
        "copilot-pull-request-reviewer[bot]",
        "### 🟡 Changes recommended\n\n<summary><strong>2 open issues</strong></summary>",
      ),
    ),
  ).toBe(false);
  // A person saying the same still counts
  expect(emptyCopilotReview(review("someone", "No open issues"))).toBe(false);
});

test("a check run again or superseded counts once, as its latest", () => {
  expect(
    latestChecks([
      {
        name: "Report",
        state: "FAILURE",
        url: "old",
        at: "2026-12-04T14:00:00Z",
      },
      {
        name: "Report",
        state: "SUCCESS",
        url: "new",
        at: "2026-12-04T15:00:00Z",
      },
      {
        name: "Build",
        state: "SUCCESS",
        url: "done",
        at: "2026-12-04T15:00:00Z",
      },
      { name: "Build", state: "PENDING", url: "again", at: null },
    ]),
  ).toEqual([
    {
      name: "Report",
      state: "SUCCESS",
      url: "new",
      at: "2026-12-04T15:00:00Z",
    },
    { name: "Build", state: "PENDING", url: "again", at: null },
  ]);
});

const comment = (id: string, login: string, createdAt: string) => ({
  id,
  author: { login },
  authorAssociation: "NONE",
  body: `Comment ${id}`,
  createdAt,
  url: `https://github.com/a/b/pull/1#${id}`,
});

const full: Full = {
  viewer: "me",
  number: 1,
  title: "Fix it",
  url: "https://github.com/a/b/pull/1",
  state: "OPEN",
  mergeable: "CONFLICTING",
  mergeState: "DIRTY",
  head: "abc",
  branch: "fix-it",
  base: "main",
  defaultBranch: "main",
  stack: null,
  fork: false,
  headRepo: "a/b",
  maintainersCanPush: true,
  checks: "FAILURE",
  checksRun: [
    { name: "Lint", state: "FAILURE", url: "lint", at: null },
    { name: "Test", state: "SUCCESS", url: "test", at: null },
  ],
  reviews: [],
  threads: [
    {
      id: "answered",
      isResolved: false,
      isOutdated: false,
      path: "a.ts",
      line: 3,
      comments: {
        nodes: [
          comment("c1", "reviewer", "2026-12-04T10:00:00Z"),
          comment("c2", "me", "2026-12-04T10:05:00Z"),
        ],
      },
    },
    {
      id: "open",
      isResolved: false,
      isOutdated: false,
      path: "b.ts",
      line: null,
      comments: { nodes: [comment("c3", "stranger", "2026-12-04T10:00:00Z")] },
    },
  ],
  comments: [
    comment("old", "reviewer", "2026-12-01T00:00:00Z"),
    comment("new", "reviewer", "2026-12-04T12:00:00Z"),
  ],
};

test("a read finds failed checks, threads someone else spoke last in, new comments and conflicts", async () => {
  const events = await Effect.runPromise(
    eventsOf(
      "a/b",
      full,
      Date.parse("2026-12-04T00:00:00Z"),
      (_repo, _viewer, login) => Effect.succeed(login === "reviewer"),
      1,
    ),
  );

  expect(events.map(({ key, trusted }) => [key, trusted])).toEqual([
    ["check:abc:Lint", true],
    ["thread:open:c3", false],
    ["comment:new", true],
    ["conflict:abc", true],
  ]);
});
