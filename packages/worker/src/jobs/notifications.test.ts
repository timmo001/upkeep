/** When a pull request's notification tells only of bots and you. */
import { expect, test } from "bun:test";
import { type Item, movedSinceRead, onlyBotsOrYou } from "./notifications";

const copilot = {
  __typename: "PullRequestReview",
  author: { __typename: "Bot", login: "copilot-pull-request-reviewer" },
};

const yourCommit = {
  __typename: "PullRequestCommit",
  commit: { author: { user: { login: "You" } } },
};

const comment = (login: string): Item => ({
  __typename: "IssueComment",
  author: { __typename: "User", login },
});

test("Copilot's reviews and your own pushes are nothing for you", () => {
  expect(onlyBotsOrYou([copilot, yourCommit, copilot], "you")).toBe(true);
  expect(onlyBotsOrYou([comment("you")], "you")).toBe(true);
});

test("a read or done thread counts again only once something comes since", () => {
  const thread = (unread: boolean, lastRead: string | null) => ({
    unread,
    updated_at: "2026-12-07T12:00:00Z",
    last_read_at: lastRead,
  });

  expect(movedSinceRead(thread(true, "2026-12-07T13:00:00Z"))).toBe(true);
  expect(movedSinceRead(thread(false, null))).toBe(true);
  // Merged after you read it
  expect(movedSinceRead(thread(false, "2026-12-07T11:00:00Z"))).toBe(true);
  // Read and cleared since, which GitHub still lists
  expect(movedSinceRead(thread(false, "2026-12-07T12:30:00Z"))).toBe(false);
});

test("a person's comment, or anything it can't tell, keeps it", () => {
  expect(onlyBotsOrYou([copilot, comment("someone")], "you")).toBe(false);
  expect(onlyBotsOrYou([copilot, { __typename: "ClosedEvent" }], "you")).toBe(
    false,
  );
  // Nothing since you last read it says nothing either way
  expect(onlyBotsOrYou([], "you")).toBe(false);
});
