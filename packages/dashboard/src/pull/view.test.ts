/**
 * The text of a pull request cut up for its card: nothing GitHub shows is lost,
 * and what it hides is left out of the drawing but never out of the source.
 */
import { expect, test } from "bun:test";
import { blocksOf, githubText, piecesOf } from "./view.ts";

test("cuts the text at the user's boxes and leaves comments out, keeping line numbers", () => {
  const body = [
    "## Checklist",
    "<!--",
    "  hidden",
    "-->",
    "- [x] Tested <!-- aside -->",
    "- [ ] Understood",
    "",
    "```",
    "<!-- shown in code -->",
    "```",
  ].join("\n");

  expect(blocksOf(body, [{ line: 6, label: "Understood" }])).toEqual([
    { kind: "text", line: 1, text: "## Checklist\n- [x] Tested " },
    { kind: "box", line: 6, label: "Understood" },
    { kind: "text", line: 8, text: "```\n<!-- shown in code -->\n```" },
  ]);
});

test("draws a blank by name until its number is known, and leaves code alone", () => {
  const blank = {
    name: "docs",
    repo: "home-assistant/home-assistant.io",
    headRepo: "octocat/home-assistant.io",
    branch: "docs",
  };

  expect(
    githubText("See {{upkeep:docs}} and `#1`", "octocat/repo", [blank]),
  ).toBe("See `blank: docs, filled in once it's opened` and `#1`");

  expect(
    githubText("{{upkeep:docs}}, #2", "octocat/repo", [
      { ...blank, number: 7 },
    ]),
  ).toBe(
    "[home-assistant/home-assistant.io#7](https://github.com/home-assistant/home-assistant.io/pull/7), [#2](https://github.com/octocat/repo/pull/2)",
  );
});

test("shows characters that can't be seen, and blanks, as what they are", () => {
  expect(piecesOf("a\u202Eb {{upkeep:docs}}\r")).toEqual([
    { kind: "text", text: "a" },
    { kind: "unseen", code: "U+202E" },
    { kind: "text", text: "b " },
    { kind: "blank", name: "docs" },
  ]);
});
