/**
 * `rewrite` as properties: replacing an entry twice with the same text is
 * replacing it once, every other part of the page stays byte for byte, and
 * the page never gains history (an "Earlier" or "Changes" section, or a
 * second copy of the heading). A new entry named for a `##` section goes at
 * the end of that section, with every other part of the page unchanged.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { rewrite, sectionOf } from "./rewrite.ts";
import { entryText } from "./sections.ts";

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

const sectionNames = [
  "Summary",
  "Quirks",
  "Decisions",
  "Standing notes",
  "Recently",
] as const;

const layoutOf = gen.array(
  gen.record({
    name: gen.constantFrom(...sectionNames),
    entries: gen.int({ min: 0, max: 2 }),
    intro: gen.bool(),
  }),
  { minLength: 0, maxLength: 5 },
);

/** A page of `##` sections, each with an intro and `###` entries of its own, with or without its final newline. */
const sectioned = (
  layout: ReadonlyArray<{
    readonly name: string;
    readonly entries: number;
    readonly intro: boolean;
  }>,
  ended: boolean,
) => {
  const seen = new Set<string>();

  const kept = layout.filter((each) => {
    if (seen.has(each.name)) return false;

    seen.add(each.name);

    return true;
  });

  const markdown = [
    "---",
    "title: Test",
    "---",
    "",
    "# Test",
    "",
    "First paragraph.",
    "",
    ...kept.flatMap((each) => [
      `## ${each.name}`,
      "",
      ...(each.intro ? ["Some words.", ""] : []),
      ...Array.from({ length: each.entries }, (_, entry) => [
        `### ${each.name} ${entry}`,
        "",
        `Entry ${entry}.`,
        "",
      ]).flat(),
    ]),
  ].join("\n");

  return ended ? markdown : markdown.trimEnd();
};

const targets = gen.constantFrom(...sectionNames, "Missing");

propTest(
  "a new entry goes at the end of its section, and the rest of the page is unchanged",
  property(
    layoutOf,
    gen.bool(),
    targets,
    textOf,
    (layout, ended, target, text, cx) => {
      const markdown = sectioned(layout, ended);
      const before = split(markdown);
      const once = rewrite(markdown, "Fresh", text, target);
      const after = split(once);

      cx.collect(before.has(`## ${target}`) ? "in its section" : "no section");

      expect(after.get("### Fresh")?.trim()).toBe(`### Fresh\n\n${text}`);
      expect(entryText(once, "Fresh")).toBe(`### Fresh\n\n${text}`);

      for (const [heading, part] of before)
        expect(after.get(heading)?.trimEnd()).toBe(part.trimEnd());

      const keys = [...before.keys()];
      const own = keys.indexOf(`## ${target}`);

      const nextTop = keys.findIndex(
        (key, at) => at > own && key.startsWith("## "),
      );

      const last =
        own === -1 ? keys.length : nextTop === -1 ? keys.length : nextTop;

      expect([...after.keys()]).toEqual([
        ...keys.slice(0, last),
        "### Fresh",
        ...keys.slice(last),
      ]);
    },
  ).cover("in its section", 20),
);

propTest(
  "placing an entry in a section twice is placing it once",
  property(
    layoutOf,
    gen.bool(),
    targets,
    textOf,
    (layout, ended, target, text) => {
      const once = rewrite(sectioned(layout, ended), "Fresh", text, target);

      expect(rewrite(once, "Fresh", text, target)).toBe(once);
    },
  ),
);

propTest(
  "an entry the page already has is replaced where it is, whatever section the change names",
  property(
    layoutOf,
    gen.bool(),
    targets,
    textOf,
    (layout, ended, target, text, cx) => {
      const markdown = sectioned(layout, ended);
      const name = layout[0] === undefined ? "" : `${layout[0].name} 0`;

      cx.assume(markdown.includes(`### ${name}`) && name !== "");

      expect(rewrite(markdown, name, text, target)).toBe(
        rewrite(markdown, name, text),
      );
    },
  ),
);

propTest(
  "a decision goes in Decisions unless it names a section",
  property(gen.constantFrom("Quirks", undefined), (named) => {
    expect(sectionOf({ kind: "decision", section: named })).toBe(
      named ?? "Decisions",
    );
    expect(sectionOf({ kind: "fix", section: named })).toBe(named);
  }),
);
