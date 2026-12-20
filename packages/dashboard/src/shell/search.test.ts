/**
 * The shared filter rules, as property tests: a search matches a text that
 * holds all its words in any order and case, an empty search matches every
 * text, and a facet's counts add up to the rows counted.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { countBy, matchesQuery } from "./search.ts";

const word = gen.constantFrom("build", "docs", "lint", "run", "w1", "GitHub");

const words = gen.array(word, { minLength: 0, maxLength: 4 });

propTest(
  "a search matches a text that holds all its words, in any order and case",
  property(words, words, (inText, extra) => {
    const text = [...inText, ...extra].join(" · ");
    const query = ` ${inText.toReversed().join("   ").toUpperCase()} `;

    expect(matchesQuery(text, query)).toBe(true);
  }),
);

propTest(
  "a search with a word the text lacks matches nothing",
  property(words, (inText) => {
    expect(matchesQuery(inText.join(" "), "zzz-missing")).toBe(false);
    expect(matchesQuery(inText.join(" "), "")).toBe(true);
  }),
);

propTest(
  "a facet's counts add up to the rows counted",
  property(words, (list) => {
    const counts = countBy(list, (item) => item.toLowerCase());

    expect([...counts.values()].reduce((a, b) => a + b, 0)).toBe(list.length);

    for (const [key, count] of counts)
      expect(list.filter((item) => item.toLowerCase() === key).length).toBe(
        count,
      );
  }),
);
