/** How a wiki page is read for the search index, and an agent's entries found. */
import { expect, test } from "bun:test";
import { fenced, pageOf } from "./Wiki";

test("a page's title, kind, repositories, links, tags and day come from its frontmatter", () => {
  const page = pageOf(
    "sources/wcag-2-2",
    [
      "---",
      "source: WCAG 2.2",
      "kind: spec",
      "links:",
      "  - https://www.w3.org/TR/WCAG22/",
      "repos:",
      "  - timmo001/groundwork",
      "tags: []",
      "checked: 2026-12-07",
      "---",
      "",
      "## Summary",
    ].join("\n"),
  );

  expect(page).toEqual({
    path: "sources/wcag-2-2",
    title: "WCAG 2.2",
    kind: "spec",
    repos: ["timmo001/groundwork"],
    links: ["https://www.w3.org/TR/WCAG22/"],
    tags: [],
    checked: "2026-12-07",
    body: "## Summary",
  });
});

test("a page without frontmatter is indexed by its file name", () => {
  expect(pageOf("index", "# Index\n\nEvery page.")).toMatchObject({
    title: "index",
    kind: null,
    repos: [],
    body: "# Index\n\nEvery page.",
  });
});

test("a repository page names its repository", () => {
  expect(
    pageOf(
      "repos/timmo001/upkeep",
      "---\nrepo: timmo001/upkeep\nkind: repo\nchecked: 2026-12-07\n---\n\n## Pages",
    ),
  ).toMatchObject({ title: "timmo001/upkeep", repos: ["timmo001/upkeep"] });
});

test("only a block tagged with the name is read", () => {
  const said = 'Done.\n\n```json\n[1]\n```\n\n```wiki\n[{"about":"x"}]\n```';

  expect(fenced(said, "wiki")).toBe('[{"about":"x"}]');
  expect(fenced(said, "proposals")).toBeUndefined();
});
