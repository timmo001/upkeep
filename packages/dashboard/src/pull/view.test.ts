/**
 * The text of a pull request cut up for its card: nothing GitHub shows is lost,
 * and what it hides is left out of the drawing but never out of the source.
 */
import { RepoSlug } from "@upkeep/api/ids";
import { expect, test } from "bun:test";
import { blocksOf, githubText, piecesOf, referencesOf } from "./view.ts";

test("cuts the text into pieces at the user's boxes, list items and headings, keeping line numbers", () => {
  const body = [
    "## Checklist",
    "<!--",
    "  hidden",
    "-->",
    "- [x] Tested <!-- aside -->",
    "  - on [this][ref]",
    "- [ ] Understood",
    "",
    "[ref]: https://example.com",
    "```",
    "<!-- shown in code -->",
    "```",
  ].join("\n");

  expect(blocksOf(body, [{ line: 7, label: "Understood" }])).toEqual([
    { kind: "text", line: 1, text: "## Checklist", indent: 0 },
    { kind: "text", line: 5, text: "- [x] Tested ", indent: 0 },
    { kind: "text", line: 6, text: "- on [this][ref]", indent: 1 },
    { kind: "box", line: 7, label: "Understood" },
    {
      kind: "text",
      line: 10,
      text: "```\n<!-- shown in code -->\n```",
      indent: 0,
    },
  ]);
  expect(referencesOf(body)).toBe("[ref]: https://example.com");
});

test("draws a blank by name until its number is known, and leaves code alone", () => {
  const blank = {
    name: "docs",
    repo: RepoSlug.make("home-assistant/home-assistant.io"),
    headRepo: RepoSlug.make("octocat/home-assistant.io"),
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
