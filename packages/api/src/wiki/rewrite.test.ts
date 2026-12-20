/**
 * `rewrite` as properties: replacing an entry twice with the same text is
 * replacing it once, every other part of the page stays byte for byte, and
 * the page never gains history (an "Earlier" or "Changes" section, or a
 * second copy of the heading).
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { rewrite } from "./rewrite.ts";

const names = ["Alpha", "Beta", "Gamma", "Delta"] as const;

const bodyOf = gen.array(
  gen.constantFrom(
    "one",
    "two words",
    "- an item",
    "Says: it works",
    "Kind: fact",
  ),
  { minLength: 0, maxLength: 3 },
);

/** Entry text without headings, as proposals carry it. */
const textOf = gen
  .array(gen.constantFrom("now it says this", "and this", "- a point"), {
    minLength: 1,
    maxLength: 3,
  })
  .map((lines) => lines.join("\n"));

const sectionsOf = gen.array(
  gen.record({ name: gen.constantFrom(...names), body: bodyOf }),
  { minLength: 0, maxLength: 4 },
);

const page = (
  sections: ReadonlyArray<{
    readonly name: string;
    readonly body: ReadonlyArray<string>;
  }>,
  tail: boolean,
) => {
  const seen = new Set<string>();

  const kept = sections.filter((section) => {
    if (seen.has(section.name)) return false;

    seen.add(section.name);

    return true;
  });

  return [
    "---",
    "title: Test",
    "---",
    "",
    "# Test",
    "",
    "First paragraph.",
    "",
    ...kept.flatMap((section) => [
      `### ${section.name}`,
      "",
      ...section.body,
      "",
    ]),
    ...(tail ? ["## After", "", "Last words."] : []),
  ].join("\n");
};

/** The page split at its `##` and `###` headings: the preamble, then each section's text. */
const split = (markdown: string) => {
  const parts = new Map<string, string>();
  let name = "";
  let current: Array<string> = [];

  for (const line of markdown.split("\n")) {
    if (/^#{2,3} /.test(line)) {
      parts.set(name, current.join("\n"));
      name = line;
      current = [line];
    } else {
      current.push(line);
    }
  }

  parts.set(name, current.join("\n"));

  return parts;
};

propTest(
  "rewriting an entry twice with the same text is the same as once",
  property(
    sectionsOf,
    gen.bool(),
    gen.constantFrom(...names),
    textOf,
    (made, tail, name, text, cx) => {
      const markdown = page(made, tail);
      const once = rewrite(markdown, name, text);

      cx.collect(markdown.includes(`### ${name}`) ? "replaced" : "appended");

      expect(rewrite(once, name, text)).toBe(once);
    },
  ),
);

propTest(
  "rewriting an entry leaves every other section byte for byte",
  property(
    sectionsOf,
    gen.bool(),
    gen.constantFrom(...names),
    textOf,
    (made, tail, name, text) => {
      const markdown = page(made, tail);
      const before = split(markdown);
      const after = split(rewrite(markdown, name, text));
      const own = `### ${name}`;

      for (const [heading, section] of before) {
        if (heading === own) continue;

        expect(after.get(heading)?.trimEnd()).toBe(section.trimEnd());
      }

      expect(after.get(own)?.trim()).toBe(`${own}\n\n${text}`);
    },
  ),
);

propTest(
  "a rewrite never stacks history or a second copy of the heading",
  property(
    sectionsOf,
    gen.bool(),
    gen.constantFrom(...names),
    textOf,
    gen.int({ min: 1, max: 3 }),
    (made, tail, name, text, times) => {
      let markdown = page(made, tail);

      for (let count = 0; count < times; count++)
        markdown = rewrite(markdown, name, text);

      expect(
        markdown.split("\n").filter((line) => line === `### ${name}`),
      ).toHaveLength(1);
      expect(markdown).not.toContain("Earlier");
      expect(markdown).not.toContain("Changes");
      expect(markdown.split(text)).toHaveLength(2);
    },
  ),
);

propTest(
  "rewriting the body keeps the front matter and title and is the same twice",
  property(sectionsOf, gen.bool(), textOf, (made, tail, text) => {
    const markdown = page(made, tail);
    const once = rewrite(markdown, undefined, text);

    expect(rewrite(once, undefined, text)).toBe(once);
    expect(once.startsWith("---\ntitle: Test\n---\n\n# Test\n\n")).toBe(true);
    expect(once.endsWith(`${text}\n`)).toBe(true);
    expect(once).not.toContain("First paragraph.");
  }),
);
