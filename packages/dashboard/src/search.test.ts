/**
 * Tests what a pasted GitHub link offers in the quick search: only the
 * places Upkeep has for it, so it never opens an Attention page that's empty.
 */
import { expect, test } from "bun:test";
import { linkOptions } from "./search.ts";

const pull = "https://github.com/acme/widgets/pull/12";

const data: Parameters<typeof linkOptions>[1] = {
  attention: [{ url: pull, title: "Fix the widget" }],
  shepherd: [
    {
      id: "pr-1",
      repo: "acme/widgets",
      number: 12,
      title: "Fix the widget",
      branch: "fix-widget",
    },
  ],
  repos: [{ repo: "acme/widgets", name: null, title: "Widgets" }],
  releases: [{ repo: "acme/widgets", name: "Widgets" }],
};

const labels = (query: string) =>
  linkOptions(query, data).map((option) => option.label);

test("a pull request Upkeep knows opens everywhere it shows", () => {
  expect(labels(pull)).toEqual([
    "Open in Attention",
    "Open in Shepherd",
    "Open Widgets",
    "Release comparison for Widgets",
    "Open on GitHub",
  ]);
  expect(linkOptions(pull, data).every((option) => option.pinned)).toBe(true);
});

test("an item Attention doesn't hold doesn't offer its empty page", () => {
  expect(labels("https://github.com/acme/widgets/issues/99")).toEqual([
    "Open Widgets",
    "Release comparison for Widgets",
    "Open on GitHub",
  ]);
});

test("a repository link offers the repository, case aside", () => {
  expect(labels("https://github.com/Acme/Widgets")).toEqual([
    "Open Widgets",
    "Release comparison for Widgets",
    "Open on GitHub",
  ]);
});

test("an untracked repository's link only goes to GitHub", () => {
  expect(labels("https://github.com/someone/else/pull/3")).toEqual([
    "Open on GitHub",
  ]);
});

test("anything that isn't a GitHub link offers nothing", () => {
  expect(labels("shepherd")).toEqual([]);
  expect(labels("https://example.com/acme/widgets")).toEqual([]);
});
