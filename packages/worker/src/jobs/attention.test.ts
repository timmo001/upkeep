/** How the attention job reads GitHub's signals from what it finds. */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  labelSearches,
  leftoversOf,
  notificationSignals,
  ownedIn,
  type Pull,
  priorityOf,
  read,
  requestFor,
} from "./attention";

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

const head = "20ed7f935f336abfa5b493201c7a60f4fe50d6dd";

// Copilot's overviews as it writes them, cut down
const approveNoIssues = `<!-- ccr-overview-v2 -->

### 🟢 Approval recommended

The image collection management changes have no active review issues.

**No open issues** 🎉

<sub>Review effort: Balanced</sub>`;

const approveOneIssue = `<!-- ccr-overview-v2 -->

### 🟢 Approval recommended

No active review issues are reported for the change.

<details open>
<summary><strong>1 open issue</strong></summary>

- [Exclude empty histories from area calculation](https://github.com/o/r/pull/1#discussion_r1)
</details>`;

const closerLook = `<!-- ccr-overview-v2 -->

### 🔵 Needs a closer look

**No open issues** 🎉`;

const pull = (fields: Partial<Pull> = {}): Pull => ({
  __typename: "PullRequest",
  url: "https://github.com/octo/app/pull/7",
  number: 7,
  title: "Add a thing",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-02T00:00:00Z",
  author: { __typename: "User", login: "someone" },
  repository: { nameWithOwner: "octo/app", viewerPermission: "WRITE" },
  comments: { nodes: [] },
  participants: { nodes: [] },
  labels: { nodes: [{ name: "Dashboards" }] },
  isDraft: false,
  mergeable: "MERGEABLE",
  reviewDecision: "REVIEW_REQUIRED",
  authorAssociation: "MEMBER",
  headRefOid: head,
  copilotReview: { nodes: [{ body: approveNoIssues, commit: { oid: head } }] },
  baseRefName: "dev",
  closingIssuesReferences: { nodes: [] },
  commits: {
    nodes: [
      {
        commit: {
          committedDate: "2026-12-02T00:00:00Z",
          statusCheckRollup: { state: "SUCCESS" },
        },
      },
    ],
  },
  reviewRequests: { totalCount: 0, nodes: [] },
  reviewThreads: { nodes: [] },
  latestReviews: { nodes: [] },
  ...fields,
});

const queue = (node: Pull) =>
  read(node, "you", false, noTeams).item.signals.filter(
    (signal) => signal.kind === "approvable" || signal.kind === "reviewable",
  );

test("Copilot's approval with no open issues on a maintainer's latest commit is ready to approve", () => {
  expect(queue(pull())).toEqual([
    { kind: "approvable", detail: "Copilot, maintainer" },
  ]);
});

test("Copilot's approval counts for agreed work from a contributor, but not without it", () => {
  const contributor = pull({ authorAssociation: "CONTRIBUTOR" });

  expect(queue(contributor)).toEqual([{ kind: "reviewable", detail: null }]);
  expect(
    queue({
      ...contributor,
      closingIssuesReferences: {
        nodes: [{ url: "https://github.com/octo/app/issues/1" }],
      },
    }),
  ).toEqual([{ kind: "approvable", detail: "Copilot, agreed work" }]);
});

test("a pull request waiting on its parent stays out of the review queue until the parent merges", () => {
  const waiting = { nodes: [{ name: "has-parent" }] };
  const merged = { nodes: [{ name: "has-parent" }, { name: "parent-merged" }] };

  expect(queue(pull({ labels: waiting }))).toEqual([]);
  expect(queue(pull({ labels: merged }))).toEqual([
    { kind: "approvable", detail: "Copilot, maintainer" },
  ]);
});

test("Copilot's approval with an open issue, on an older commit, or a closer look isn't enough", () => {
  for (const copilotReview of [
    { nodes: [{ body: approveOneIssue, commit: { oid: head } }] },
    { nodes: [{ body: approveNoIssues, commit: { oid: "older" } }] },
    { nodes: [{ body: closerLook, commit: { oid: head } }] },
    { nodes: [] },
  ]) {
    expect(queue(pull({ copilotReview }))).toEqual([
      { kind: "reviewable", detail: "maintainer" },
    ]);
  }
});

test("one already approved waits only on a merge, and your approval of the latest commit takes it out", () => {
  expect(queue(pull({ reviewDecision: "APPROVED" }))).toEqual([]);

  const yours = (oid: string) =>
    pull({
      latestReviews: {
        nodes: [
          {
            author: { __typename: "User", login: "you" },
            state: "APPROVED",
            submittedAt: "2026-12-03T00:00:00Z",
            commit: { oid },
          },
        ],
      },
    });

  expect(queue(yours(head))).toEqual([]);
  // A new commit since brings it back
  expect(queue(yours("older"))).toEqual([
    { kind: "approvable", detail: "Copilot, maintainer" },
  ]);
});

test("an open thread keeps it out of the queue, an outdated one doesn't", () => {
  const thread = (isOutdated: boolean) => ({
    nodes: [
      {
        isResolved: false,
        isOutdated,
        comments: { nodes: [{ author: null }] },
      },
    ],
  });

  expect(queue(pull({ reviewThreads: thread(true) }))).toHaveLength(1);
  expect(queue(pull({ reviewThreads: thread(false) }))).toEqual([]);
});

test("pending checks, no right to merge, a draft or a bot keep it out of the queue", () => {
  const pending = {
    nodes: [
      {
        commit: {
          committedDate: "2026-12-02T00:00:00Z",
          statusCheckRollup: { state: "PENDING" },
        },
      },
    ],
  };

  for (const node of [
    pull({ commits: pending }),
    pull({
      repository: { nameWithOwner: "octo/app", viewerPermission: "READ" },
    }),
    pull({ isDraft: true }),
    pull({ author: { __typename: "Bot", login: "renovate" } }),
  ]) {
    expect(queue(node)).toEqual([]);
  }
});

test("CODEOWNERS gives the integrations you own, not ones you're only beside", () => {
  const codeowners = [
    "# Integrations",
    "/homeassistant/components/lyric/ @Timmo001",
    "/tests/components/lyric/ @timmo001",
    "/homeassistant/components/system_bridge/ @someone @timmo001",
    "/homeassistant/components/hue/ @balloob @timmo0011",
    "# /homeassistant/components/old/ @timmo001",
  ].join("\n");

  expect(ownedIn(codeowners, "timmo001")).toEqual([
    "integration: lyric",
    "integration: system_bridge",
  ]);
});

test("label searches match any of their labels and stay short", () => {
  const labels = Array.from(
    { length: 12 },
    (_, index) => `integration: component_${index}`,
  );

  const searches = labelSearches(labels, "org:some-org is:open");

  expect(searches.length).toBeGreaterThan(1);
  expect(searches.every((search) => search.length <= 250)).toBe(true);
  expect(searches[0]).toStartWith(
    'org:some-org is:open label:"integration: component_0","integration: component_1"',
  );
});

const minute = 60_000;
const start = Date.parse("2026-12-10T00:00:00Z");
const iso = (at: number) => new Date(at).toISOString();

propTest(
  "your reply from a minute before the notification on settles its mention and unread, never its review request",
  property(
    gen.constantFrom("mention", "review_requested", "subscribed", "author"),
    gen.bool(),
    gen.bool(),
    gen.int({ min: 0, max: 600 }),
    gen.int({ min: -300, max: 300 }),
    (reason, unread, replied, notifiedAt, replyAfter) => {
      const updated = start + notifiedAt * minute;
      const answeredAt = replied ? updated + replyAfter * 1_000 : null;
      const thread = { reason, unread, updated_at: iso(updated) };

      // Worked out here: a reply no more than 60 seconds before it counts
      const answered = replied && replyAfter >= -60;

      const kinds = notificationSignals(thread, "you", answeredAt).map(
        (signal) => signal.kind,
      );

      expect(kinds.includes("unread")).toBe(unread && !answered);
      expect(kinds.includes("mentioned")).toBe(
        reason === "mention" && !answered,
      );
      expect(kinds.includes("review-requested")).toBe(
        reason === "review_requested",
      );
    },
  ),
);

propTest(
  "you answered an item when your comment or review is the latest, at its time",
  property(
    gen.array(
      gen.tuple(
        gen.constantFrom("you", "someone", "renovate[bot]"),
        gen.int({ min: 1, max: 600 }),
        gen.bool(),
      ),
      { maxLength: 5 },
    ),
    (events) => {
      const author = (login: string) => ({
        __typename: login.endsWith("[bot]") ? "Bot" : "User",
        login,
      });

      // Only the latest comment is read, and every latest review
      const comments = events.filter(([, , comment]) => comment);
      const latest = comments.toSorted(([, a], [, b]) => a - b).at(-1);
      const reviews = events.filter(([, , comment]) => !comment);

      const node = pull({
        comments: {
          nodes:
            latest === undefined
              ? []
              : [
                  {
                    author: author(latest[0]),
                    createdAt: iso(start + latest[1] * minute),
                  },
                ],
        },
        latestReviews: {
          nodes: reviews.map(([login, at]) => ({
            author: author(login),
            state: "COMMENTED",
            submittedAt: iso(start + at * minute),
          })),
        },
      });

      // Worked out here: the latest that isn't a bot's, if it's yours
      const last = [...(latest === undefined ? [] : [latest]), ...reviews]
        .filter(([login]) => !login.endsWith("[bot]"))
        .toSorted(([, a], [, b]) => b - a)[0];

      const sameTime =
        last !== undefined &&
        [...(latest === undefined ? [] : [latest]), ...reviews].some(
          ([login, at]) =>
            at === last[1] && login !== last[0] && !login.endsWith("[bot]"),
        );

      // Two people at the same minute have no order to go by
      if (sameTime) return;

      expect(read(node, "you", false, noTeams).answeredAt).toBe(
        last?.[0] === "you" ? start + last[1] * minute : null,
      );
    },
  ),
);

propTest(
  "what the page holds and no search found is read again, except a notification's own item",
  property(
    gen.array(
      gen.tuple(
        gen.int({ min: 1, max: 20 }),
        gen.constantFrom("pull", "issue", "notification"),
        gen.bool(),
      ),
      { maxLength: 12 },
    ),
    (held) => {
      const items = held.map(([number, kind]) => ({
        url: `https://github.com/octo/app/${kind}/${number}`,
        kind,
      }));

      const found = new Map(
        held.flatMap(([number, kind, seen]) =>
          seen ? [[`https://github.com/octo/app/${kind}/${number}`, true]] : [],
        ),
      );

      expect(leftoversOf(items, found)).toEqual(
        items
          .filter((item) => item.kind !== "notification")
          .filter((item) => !found.has(item.url))
          .map((item) => item.url),
      );
    },
  ),
);

test("priority is the place of the first priority label an item carries", () => {
  const labels = ["Marketplace", "AI", "Agents", "Dashboards"];

  expect(priorityOf(["dashboards", "ai"], labels)).toBe(1);
  expect(priorityOf(["Bug"], labels)).toBeNull();
});
