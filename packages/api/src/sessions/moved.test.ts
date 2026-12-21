/**
 * The sentence a move down a model list is told in: the Log row names the
 * session and the session view doesn't, and a limit says when the model is
 * back, as a weekday, date and UTC time.
 */
import { expect, test } from "bun:test";
import { DateTime } from "effect";
import { movedText, whenText } from "./moved.ts";
import { Profile } from "./Schema.ts";

const moved = {
  from: Profile.make("claude-agent/opus#high"),
  to: Profile.make("github-copilot/claude-opus-5.5#high"),
  reason: "limit" as const,
  at: DateTime.makeUnsafe("2026-12-21T12:00:00Z"),
  backAt: DateTime.makeUnsafe("2026-12-22T09:00:00Z"),
};

test("a limit's move says when the model is back", () => {
  expect(whenText(moved.backAt)).toBe("Tue 22 Dec 09:00 UTC");
  expect(movedText(moved, "Reviewer")).toBe(
    "Moved Reviewer from claude-agent/opus#high to github-copilot/claude-opus-5.5#high: usage limit, back at Tue 22 Dec 09:00 UTC",
  );
  expect(movedText(moved)).toStartWith(
    "Moved from claude-agent/opus#high to",
  );
});

test("a move for context or a provider error has no return time", () => {
  const { backAt: _unused, ...without } = moved;

  expect(movedText({ ...without, reason: "context" })).toBe(
    "Moved from claude-agent/opus#high to github-copilot/claude-opus-5.5#high: too much context for its window",
  );
  expect(movedText({ ...without, reason: "provider" })).toEndWith(
    "provider error",
  );
});
