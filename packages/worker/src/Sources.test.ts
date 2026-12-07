/** How a source's change is spotted without counting layout churn. */
import { expect, test } from "bun:test";
import { followOf, hashOf, newestEntry, plainText, sectionOf } from "./Sources";

const page = (extra: string) => `
  <html><head><script>var build = "${extra}";</script><style>.a{}</style></head>
  <body class="${extra}">
    <h1>WCAG 2.2</h1>
    <h2>Introduction</h2><p>Intro text ${extra}</p>
    <h2>Success Criteria</h2>
    <h3>2.5.8 Target Size</h3><p>At least 24 by 24 CSS pixels.</p>
    <h2>Glossary</h2><p>Terms</p>
  </body></html>`;

test("a section is the text under its heading, up to the next at its level", () => {
  expect(sectionOf(page(""), "success criteria")).toBe(
    "2.5.8 Target Size At least 24 by 24 CSS pixels.",
  );
  expect(sectionOf(page(""), "Missing")).toBeUndefined();
});

test("markup, scripts and changes outside the section don't move its hash", () => {
  const before = sectionOf(page("one"), "Success Criteria") ?? "";
  const after = sectionOf(page("two"), "Success Criteria") ?? "";

  expect(hashOf(before)).toBe(hashOf(after));
  // The whole page does move, as its intro changed
  expect(hashOf(plainText(page("one")))).not.toBe(
    hashOf(plainText(page("two"))),
  );
});

test("a feed's newest entry is its first entry or item", () => {
  expect(
    newestEntry(
      "<feed><entry><id>tag:new</id></entry><entry><id>tag:old</id></entry></feed>",
    ),
  ).toBe("tag:new");
  expect(
    newestEntry(
      "<rss><channel><item><guid isPermaLink='false'>2</guid></item></channel></rss>",
    ),
  ).toBe("2");
});

test("a link's follow is guessed when the source doesn't say", () => {
  const source = { name: "x", links: [], look: ["y"] };

  expect(followOf(source, "https://github.com/tobi/qmd")).toBe("release");
  expect(
    followOf({ ...source, tags: "^v" }, "https://github.com/tobi/qmd"),
  ).toBe("tags");
  expect(followOf(source, "https://example.com/blog/feed")).toBe("feed");
  expect(followOf(source, "https://www.w3.org/TR/WCAG22/")).toBe("page");
  expect(
    followOf({ ...source, follow: "page" }, "https://github.com/tobi/qmd"),
  ).toBe("page");
});
