/**
 * What the wiki's own lint reads of a text, as properties: an escaped text
 * has no inline HTML or bare URLs left, escaping twice is escaping once,
 * code is left alone, and the vault's config is read with its comments and
 * trailing commas.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { configOf, escaped, lintPage, textProblems } from "./lint.ts";

const rules = configOf(
  `// the vault\n{\n  "ignores": [".mise/**"],\n  "config": { "MD013": false, "MD024": false, "MD041": false, },\n}\n`,
);

const words = gen.constantFrom(
  "see",
  "use <repo> for",
  "the <pkg>@<version> pair",
  "at https://example.dev/a/b.",
  "(https://example.dev/x)",
  "[a link](https://example.dev/y)",
  "<https://example.dev/z>",
  "`<kept>`",
  "plain words",
);

const lineOf = gen
  .array(words, { minLength: 1, maxLength: 4 })
  .map((parts) => parts.join(" "));

const textOf = gen
  .array(lineOf, { minLength: 1, maxLength: 3 })
  .map((lines) => `${lines.join("\n\n")}\n`);

const rulesOf = (markdown: string) =>
  lintPage("page.md", markdown, rules)
    .map((found) => found.what.split(" ")[0] ?? "")
    .filter((name) => name.startsWith("MD033") || name.startsWith("MD034"));

propTest(
  "an escaped text has no inline HTML or bare URLs left for the lint",
  property(textOf, (text, cx) => {
    cx.collect(rulesOf(text).length > 0 ? "had findings" : "was clean");

    expect(rulesOf(escaped(text))).toEqual([]);
  }),
);

propTest(
  "escaping twice is escaping once",
  property(textOf, (text) => {
    expect(escaped(escaped(text))).toBe(escaped(text));
  }),
);

test("code is left as it is, fenced or in a span", () => {
  const code = "```\nuse <repo> at https://example.dev\n```\n";

  expect(escaped(code)).toBe(code);
  expect(escaped("a `<repo>` b")).toBe("a `<repo>` b");
});

test("the vault's config is read with its comments and trailing commas", () => {
  expect(rules).toEqual({ MD013: false, MD024: false, MD041: false });
  expect(configOf("not json at all")).toEqual({});
});

test("a text that reads as cut off, or a new page without front matter, is a problem", () => {
  expect(textProblems("fix", "Typ")).toHaveLength(1);
  expect(textProblems("fix", "")).toEqual(["The text is empty"]);
  expect(textProblems("fix", "- one fine")).toEqual([]);
  expect(textProblems("new-page", "# Page\n\nbody words here")).toHaveLength(1);
  expect(textProblems("new-page", "---\ntitle: A\n---\n\nbody words")).toEqual(
    [],
  );
  expect(
    textProblems("new-page", "---\n- a\n- b\n---\n\nbody words"),
  ).toHaveLength(1);
});
