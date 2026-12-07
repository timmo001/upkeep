/** When a pull request's notification tells only of bots and you. */
import { expect, test } from "bun:test";
import { type Item, onlyBotsOrYou } from "./notifications";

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

test("a person's comment, or anything it can't tell, keeps it", () => {
  expect(onlyBotsOrYou([copilot, comment("someone")], "you")).toBe(false);
  expect(onlyBotsOrYou([copilot, { __typename: "ClosedEvent" }], "you")).toBe(
    false,
  );
  // Nothing since you last read it says nothing either way
  expect(onlyBotsOrYou([], "you")).toBe(false);
});
