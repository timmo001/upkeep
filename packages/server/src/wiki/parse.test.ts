/**
 * `parsePage` as properties: only `design decision` entries become decisions,
 * `his` is never true for a proposed or reported entry, and facts come only
 * from fact and quirk entries.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { decisionsOf, factsOf, parsePage } from "./parse.ts";

const kinds = [
  "design decision, set by him on 2026-12-18",
  "design decision, proposed by an agent",
  "design decision, reported by an agent",
  "design decision, set by him, proposed again",
  "Design Decision (set by him)",
  "design decision",
  "fact",
  "quirk",
  "note",
  "decision",
] as const;

const headings = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"] as const;

const entries = gen.array(
  gen.record({
    kind: gen.constantFrom(...kinds),
    says: gen.constantFrom("It works", "It doesn't"),
    noKind: gen.bool(),
  }),
  { minLength: 0, maxLength: 5 },
);

const pageOf = (
  made: ReadonlyArray<{
    readonly kind: string;
    readonly says: string;
    readonly noKind: boolean;
  }>,
) =>
  [
    "# Page",
    "",
    "Intro.",
    "",
    ...made.flatMap((entry, index) => [
      `### ${headings[index]}`,
      "",
      ...(entry.noKind ? [] : [`Kind: ${entry.kind}`]),
      `Says: ${entry.says}`,
      "",
    ]),
  ].join("\n");

const isDecision = (kind: string) =>
  kind.toLowerCase().startsWith("design decision");

propTest(
  "only design decision entries become decisions",
  property(entries, (made, cx) => {
    const found = decisionsOf(pageOf(made));

    const expected = made.flatMap((entry, index) =>
      !entry.noKind && isDecision(entry.kind) ? [headings[index] ?? ""] : [],
    );

    cx.collect(expected.length === 0 ? "none" : "some");

    expect(found.map((decision) => decision.heading)).toEqual(expected);
  }),
);

propTest(
  "his is never true for a proposed or reported entry",
  property(entries, (made) => {
    const found = decisionsOf(pageOf(made));

    const kept = made.filter(
      (entry) => !entry.noKind && isDecision(entry.kind),
    );

    expect(found).toHaveLength(kept.length);

    found.forEach((decision, index) => {
      const kind = kept[index]?.kind ?? "";
      const marked = /proposed|reported/i.test(kind);

      if (marked) expect(decision.his).toBe(false);

      expect(decision.his).toBe(/set by/i.test(kind) && !marked);
    });
  }),
);

propTest(
  "facts come only from fact and quirk entries",
  property(entries, (made) => {
    const lines = factsOf(pageOf(made));

    const expected = made.flatMap((entry, index) =>
      !entry.noKind && /^(fact|quirk)/i.test(entry.kind)
        ? [`${headings[index]}: ${entry.says}`]
        : [],
    );

    expect(lines === "" ? [] : lines.split("\n")).toEqual(expected);
  }),
);

propTest(
  "a page's title is its front matter title, else its first heading, else its file name",
  property(gen.bool(), gen.bool(), (frontMatter, heading) => {
    const markdown = [
      ...(frontMatter ? ["---", "title: From the front matter", "---"] : []),
      ...(heading ? ["# From the heading"] : []),
      "",
      "A paragraph of text.",
    ].join("\n");

    expect(parsePage("notes/some-page", markdown).title).toBe(
      frontMatter
        ? "From the front matter"
        : heading
          ? "From the heading"
          : "some-page",
    );
  }),
);
