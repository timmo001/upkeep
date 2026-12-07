/** How QMD's results, as its /query answers, become the wiki's search hits. */
import { expect, test } from "bun:test";
import { pathOf, snippetOf } from "./Qmd";

test("a QMD file is a page's path in the wiki", () => {
  expect(pathOf("qmd://wiki/sources/wcag-2-2.md", "wiki")).toBe(
    "sources/wcag-2-2",
  );
  expect(pathOf("qmd://wiki/repos/timmo001/upkeep.md", "wiki")).toBe(
    "repos/timmo001/upkeep",
  );
});

test("a snippet loses QMD's hunk header and line numbers", () => {
  // As QMD 2.9.0 answered for the wiki's README
  const snippet =
    "3: @@ -2,4 @@ (1 before, 88 after)\n4: \n5: What agents and I learn from outside sources.\n6: \n7: It follows Andrej Karpathy's LLM Wiki";

  expect(snippetOf(snippet)).toBe(
    "What agents and I learn from outside sources.\nIt follows Andrej Karpathy's LLM Wiki",
  );
});
