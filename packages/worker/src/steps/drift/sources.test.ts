/**
 * What drift's sources do with what a link shows: how a link is followed,
 * how a page is reduced to what matters (its text, or one section of it), a
 * feed's newest entry, and which changes a run takes: at most the limit,
 * oldest first, with a change keeping the time it was first noticed.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import {
  compare,
  cursorAfter,
  differs,
  followOf,
  hashOf,
  newestEntry,
  oldest,
  plainText,
  sectionOf,
  show,
} from "./sources.ts";

test("a link is followed as the source says, else as its address suggests", () => {
  expect(followOf({}, "https://github.com/w3c/wcag")).toBe("release");
  expect(followOf({ tags: "^v" }, "https://github.com/w3c/wcag.git")).toBe(
    "tags",
  );
  expect(followOf({}, "https://example.test/blog/feed/")).toBe("feed");
  expect(followOf({}, "https://example.test/releases.atom")).toBe("feed");
  expect(followOf({}, "https://example.test/docs")).toBe("page");
  expect(followOf({ follow: "page" }, "https://github.com/w3c/wcag")).toBe(
    "page",
  );
});

test("a page's text has no markup, scripts or layout whitespace", () => {
  const html = `<html><head><style>p{}</style><script>var a = 1 < 2;</script></head>
    <body><!-- note --><p>One&nbsp;&amp;   two</p>
    <p>"three"</p></body></html>`;

  expect(plainText(html)).toBe('One & two "three"');
});

test("a section runs from its heading to the next one at the same level or above", () => {
  const html = `<h1>Guide</h1><p>intro</p>
    <h2>Install now</h2><p>a</p><h3>Detail</h3><p>b</p>
    <h2>Other</h2><p>c</p>`;

  expect(sectionOf(html, "install")).toBe("a Detail b");
  expect(sectionOf(html, "Other")).toBe("c");
  expect(sectionOf(html, "missing")).toBeUndefined();
});

test("a feed's newest entry is the id of its first entry or item", () => {
  expect(
    newestEntry(
      "<feed><entry><id> tag:a,1 </id></entry><entry><id>tag:a,0</id></entry></feed>",
    ),
  ).toBe("tag:a,1");
  expect(
    newestEntry(
      '<rss><channel><item><guid isPermaLink="false">g-2</guid></item><item><guid>g-1</guid></item></channel></rss>',
    ),
  ).toBe("g-2");
  expect(
    newestEntry('<feed><entry><link href="https://x.test/a"/></entry></feed>'),
  ).toBe("https://x.test/a");
  expect(newestEntry("<feed></feed>")).toBeUndefined();
});

test("the same text hashes the same, and other text doesn't", async () => {
  const [a, b, c] = await Promise.all(
    ["one", "one", "two"].map((text) => Effect.runPromise(hashOf(text))),
  );

  expect(a).toBe(b);
  expect(a).not.toBe(c);
  expect(a).toHaveLength(16);
});

test("one link shows its value alone, several show a line each", () => {
  expect(show({ "https://a.test": "v1" })).toBe("v1");
  expect(show({ "https://a.test": "v1", "https://b.test": "v2" })).toBe(
    "https://a.test: v1\nhttps://b.test: v2",
  );
});

test("no cursor seeds a source, a change keeps when it was first noticed", () => {
  const values = { "https://a.test": "v1" };
  const next = { "https://a.test": "v2" };

  expect(compare(100, undefined, values)).toEqual({ kind: "seed" });
  expect(compare(100, { values }, values)).toEqual({ kind: "same" });
  expect(compare(100, { values }, next)).toEqual({
    kind: "changed",
    changedAt: 100,
  });
  expect(compare(300, { values, changedAt: 100 }, next)).toEqual({
    kind: "changed",
    changedAt: 100,
  });
  expect(differs(values, { ...values, "https://b.test": "x" })).toBe(true);
});

test("a source back at its remembered value forgets when a change was noticed", () => {
  const values = { "https://a.test": "v1" };
  const changed = { "https://a.test": "v2" };

  expect(cursorAfter(undefined, values, { kind: "seed" })).toEqual({ values });
  expect(
    cursorAfter({ values }, changed, { kind: "changed", changedAt: 100 }),
  ).toEqual({ values, changedAt: 100 });
  expect(
    cursorAfter({ values, changedAt: 100 }, values, { kind: "same" }),
  ).toEqual({ values });

  // So a later change is dated from when it was noticed, not from the old one
  const after = cursorAfter({ values, changedAt: 100 }, values, {
    kind: "same",
  });

  expect(compare(900, after, changed)).toEqual({
    kind: "changed",
    changedAt: 900,
  });
});

const word = gen.constantFrom("alpha", "beta", "gamma", "delta", "epsilon");

const layout = gen.constantFrom(
  (text: string) => `<p>${text}</p>`,
  (text: string) => `<div class="x"><span>${text}</span></div>\n`,
  (text: string) => `  <!-- note --><b>${text}</b>  `,
  (text: string) => `<script>var a = "${text}";</script>${text}`,
);

propTest(
  "a page's hash ignores markup and whitespace, and changes with the text",
  property(
    gen.array(word, { minLength: 1, maxLength: 5 }),
    gen.array(layout, { minLength: 1, maxLength: 4 }),
    gen.array(layout, { minLength: 1, maxLength: 4 }),
    word,
    async (words, one, other, extra) => {
      const page = (wrappers: ReadonlyArray<(text: string) => string>) =>
        words
          .map((each, index) =>
            (wrappers[index % wrappers.length] ?? String)(each),
          )
          .join(" \n ");

      const hashes = await Promise.all(
        [
          plainText(page(one)),
          plainText(page(other)),
          `${plainText(page(one))} ${extra}`,
        ].map((text) => Effect.runPromise(hashOf(text))),
      );

      expect(plainText(page(one))).toBe(plainText(page(other)));
      expect(hashes[0]).toBe(hashes[1]);
      expect(hashes[0]).not.toBe(hashes[2]);
    },
  ),
);

const change = gen.record({
  repo: gen.constantFrom("a/a", "a/b", "b/a"),
  name: gen.constantFrom("one", "two", "three"),
  changedAt: gen.int({ min: 0, max: 5 }),
});

propTest(
  "a run takes at most the limit, the oldest first, and the same ones whatever the order",
  property(
    gen.array(change, { maxLength: 10 }),
    gen.int({ min: 0, max: 4 }),
    (changes, limit) => {
      const taken = oldest(changes, limit);

      expect(taken.length).toBe(Math.min(limit, changes.length));

      const times = taken.map((each) => each.changedAt);

      expect(times).toEqual(times.toSorted((a, b) => a - b));

      // Nothing left behind is older than the last one taken
      const last = times.at(-1);

      if (last !== undefined && taken.length === limit)
        for (const left of changes)
          if (!taken.includes(left))
            expect(left.changedAt).toBeGreaterThanOrEqual(last);

      expect(oldest(changes.toReversed(), limit)).toEqual(taken);
    },
  ),
);
