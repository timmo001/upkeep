/**
 * Property tests of the `notifications` rules: a thread with anything on it
 * from someone who isn't a bot or him is never dismissed, a merged dependency
 * update in a tracked repository is, and a merged pull request is at least
 * marked read. Plus the lifted cases for who counts as a bot and when a read
 * thread counts again.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import {
  type Facts,
  type Item,
  movedSinceRead,
  onlyBotsOrYou,
  rule,
} from "./rules.ts";

const you = "you";

const comment = (login: string, type = "User"): Item => ({
  __typename: "IssueComment",
  author: { __typename: type, login },
});

const copilot: Item = {
  __typename: "PullRequestReview",
  author: { __typename: "Bot", login: "copilot-pull-request-reviewer" },
};

const yourCommit: Item = {
  __typename: "PullRequestCommit",
  commit: { author: { user: { login: "You" } } },
};

const people = ["alice", "bob", "carol"] as const;

const reasons = [
  "subscribed",
  "author",
  "comment",
  "mention",
  "assign",
] as const;

const quietItem = gen.constantFrom<Item>(
  copilot,
  yourCommit,
  comment("you"),
  comment("renovate[bot]", "Bot"),
);

const anItem = gen.oneOf(
  quietItem,
  gen.constantFrom(...people).map((login) => comment(login)),
  gen.constantFrom<Item>({ __typename: "ClosedEvent" }),
);

const facts = (extra: Partial<Facts>): Facts => ({
  reason: "subscribed",
  unread: true,
  pull: { merged: false, draft: false, author: "alice", branch: "feature" },
  tracked: true,
  items: [],
  you,
  ...extra,
});

propTest(
  "a thread with anything from a person who isn't a bot or you is never dismissed",
  property(
    gen.array(anItem, { maxLength: 4 }),
    gen.constantFrom(...people),
    gen.constantFrom(...reasons),
    gen.bool(),
    gen.bool(),
    gen.bool(),
    (items, who, reason, merged, dependency, unread, cx) => {
      const withPerson = [...items, comment(who)];

      const verdict = rule(
        facts({
          reason,
          unread,
          items: withPerson,
          pull: {
            merged,
            draft: false,
            author: dependency ? "renovate[bot]" : "alice",
            branch: dependency ? "renovate/effect-4.x" : "feature",
          },
        }),
      );

      cx.collect(verdict === undefined ? "left" : verdict.action);

      expect(verdict?.action === "dismiss").toBe(false);
    },
  ),
);

propTest(
  "a merged dependency update in a tracked repository is dismissed when only bots and you were on it",
  property(
    gen.array(quietItem, { maxLength: 4 }),
    gen.constantFrom(...reasons),
    (items, reason) => {
      const pull = {
        merged: true,
        draft: false,
        author: "renovate[bot]",
        branch: "renovate/effect-4.x",
      };

      expect(rule(facts({ reason, items, pull }))?.action).toBe("dismiss");

      // Outside the tracked repositories it's only marked read, unless it mentions you
      expect(rule(facts({ reason, items, pull, tracked: false }))?.action).toBe(
        reason === "mention" ? undefined : "mark-read",
      );
    },
  ),
);

propTest(
  "any merged pull request is marked read unless it mentions you",
  property(
    gen.array(anItem, { maxLength: 4 }),
    gen.constantFrom(...reasons),
    gen.bool(),
    (items, reason, tracked) => {
      const verdict = rule(
        facts({
          reason,
          items,
          tracked,
          pull: { merged: true, draft: false, author: "alice", branch: "f" },
        }),
      );

      expect(verdict?.action).toBe(
        reason === "mention" ? undefined : "mark-read",
      );
    },
  ),
);

propTest(
  "an unread thread of an open pull request is dismissed only for bots and you, and never for a mention, review request or assignment",
  property(
    gen.array(quietItem, { minLength: 1, maxLength: 4 }),
    gen.constantFrom(...reasons, "review_requested"),
    gen.bool(),
    (items, reason, unread) => {
      const verdict = rule(facts({ reason, items, unread }));

      const personal =
        reason === "mention" ||
        reason === "assign" ||
        reason === "review_requested";

      expect(verdict?.action === "dismiss").toBe(unread && !personal);
    },
  ),
);

test("Copilot's reviews and your own pushes are nothing for you", () => {
  expect(onlyBotsOrYou([copilot, yourCommit, copilot], "you")).toBe(true);
  expect(onlyBotsOrYou([comment("you")], "you")).toBe(true);
});

test("a person's comment, or anything it can't tell, keeps it", () => {
  expect(onlyBotsOrYou([copilot, comment("someone")], "you")).toBe(false);
  expect(onlyBotsOrYou([copilot, { __typename: "ClosedEvent" }], "you")).toBe(
    false,
  );
  expect(onlyBotsOrYou([], "you")).toBe(false);
});

test("a read or done thread counts again only once something comes since", () => {
  const thread = (unread: boolean, lastRead: string | null) => ({
    unread,
    updated_at: "2026-12-07T12:00:00Z",
    last_read_at: lastRead,
  });

  expect(movedSinceRead(thread(true, "2026-12-07T13:00:00Z"))).toBe(true);
  expect(movedSinceRead(thread(false, null))).toBe(true);
  expect(movedSinceRead(thread(false, "2026-12-07T11:00:00Z"))).toBe(true);
  expect(movedSinceRead(thread(false, "2026-12-07T12:30:00Z"))).toBe(false);
});
