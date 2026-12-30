import { expect, test } from "bun:test";
import {
  blankProblem,
  boxesOf,
  localFiles,
  misleadingLinks,
  refill,
} from "./pull.ts";

test("a link whose words name another place is found, however it's written", () => {
  const found = (body: string) =>
    misleadingLinks(body).map(({ words, to }) => `${words} > ${to}`);

  expect(
    found(
      [
        "[https://github.com/acme/core](https://evil.example)",
        "see [github.com](https://evil.example/github.com)",
        "[**https://github.com/acme/core**](https://github.com/acme/other)",
        "[www.acme.org][ref] and [acme.dev][] and [acme.io]",
        '<a href="https://evil.example"><b>docs.acme.com</b></a>',
        "[https://github.com](https://github.com@evil.example)",
        "",
        "[ref]: https://evil.example/a",
        "[acme.dev]: https://evil.example/b",
        "[acme.io]: <https://evil.example/c>",
      ].join("\n"),
    ),
  ).toEqual([
    "https://github.com/acme/core > https://evil.example/",
    "github.com > https://evil.example/github.com",
    "https://github.com/acme/core > https://github.com/acme/other",
    "https://github.com > https://github.com@evil.example/",
    "www.acme.org > https://evil.example/a",
    "acme.dev > https://evil.example/b",
    "acme.io > https://evil.example/c",
    "docs.acme.com > https://evil.example/",
  ]);
});

test("a link written to be read one way is read as it's drawn", () => {
  const evil = "https://evil.example/x";

  for (const body of [
    `[https&#58;//github.com/a](${evil})`,
    `[https&colon;//github.com/a](${evil})`,
    `[https:&#47;&#47;github.com/a](${evil})`,
    `[g&#105;thub.com](${evil})`,
    `[https://g&#x69;thub.com/a](${evil})`,
    `[github\uff0ecom](${evil})`,
    `[github\u3002com](${evil})`,
    `[github&#99999999;.com github.com](${evil})`,
    "[github.com](&#104;ttps://evil.example/x)",
    "[github.com](https://github.com&#64;evil.example)",
    `<a/href="${evil}">github.com</a>`,
    `<a title="<b>" data-x='>' href="${evil}">github.com</a>`,
    `<a title="<a " href="${evil}">github.com</a>`,
    `<a title=it's href="${evil}">github.com</a>`,
    `<a title="href=https://github.com" href="${evil}">github.com</a>`,
    `<a href="${evil}"><img alt="<a href=https://github.com>">github.com</a>`,
    `<a href="x <a href="${evil}">github.com</a>`,
    `\`<b x="\` <a href="${evil}">github.com</a>`,
    // Nothing padded out of sight, however long
    `<a title="${"a".repeat(20_000)}" ${"b=c ".repeat(500)}href="${evil}">github.com</a>`,
    `\`<a href=https://github.com \` <a href="${evil}">github.com</a>`,
  ])
    expect(`${body} ${misleadingLinks(body).length > 0}`).toBe(`${body} true`);
});

test("no text is slow to read", () => {
  const full = (unit: string, head = "", tail = "") =>
    head + unit.repeat(Math.floor(65_536 / unit.length)) + tail;

  for (const [name, body] of Object.entries({
    links: full("<a href=x "),
    chain: full('<a " ="'),
    shared: full("[a.com] ", `[a.com]: https://${"y".repeat(30_000)}\n\n`),
    words: full("<b ", "<a href=x>"),
    escapes: full("\\["),
    spaces: full(" ", "[a](", "x"),
    marks: full(".", "[", "a](x)"),
    pictures: full("!["),
    images: full("<img "),
    boxes: full(" ", "- [ ]", "x\u2028y"),
  })) {
    const from = performance.now();

    misleadingLinks(body);
    localFiles(body);
    boxesOf(body, [1]);
    // Each takes tens of milliseconds at worst, and seconds if it backtracks
    expect(`${name} ${performance.now() - from < 1000}`).toBe(`${name} true`);
  }
});

test("a link with ordinary words, or words naming where it goes, isn't", () => {
  expect(
    misleadingLinks(
      [
        "[the docs](https://evil.example) for [manifest.json](./manifest.json)",
        "[Node.js](https://nodejs.org) and [#12](https://github.com/acme/core/pull/12)",
        "[github.com](https://github.com/acme/core)",
        "[www.home-assistant.io](https://home-assistant.io/)",
        "[https://acme.dev/a/](https://www.acme.dev/a)",
        "![evil.com](https://img.example/a.png) <https://acme.dev> - [ ] a box",
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("a blank is only one that's named, in the text, and nowhere else", () => {
  const text = "Docs: {{upkeep:docs}} and {{ states('sun.sun') }}";

  expect(blankProblem("A change", text, ["docs"])).toBeUndefined();
  expect(blankProblem("A change", text, [])).toContain("isn't named");
  expect(blankProblem("A change", "Docs:", ["docs"])).toContain("has no");
  expect(blankProblem("{{upkeep:docs}}", text, ["docs"])).toContain("title");
  expect(blankProblem("A change", text, ["docs", "docs"])).toContain("twice");
  expect(blankProblem("A change", text, ["Docs"])).toContain("small letters");
});

test("a blank isn't written into a text that was changed since it was sent", () => {
  expect(
    refill(
      "- [x] Tried\r\nDocs: \r",
      "- [ ] Tried\nDocs: ",
      "- [ ] Tried\nDocs: o/r#2",
    ),
  ).toBe("- [x] Tried\r\nDocs: o/r#2");
  expect(refill("Docs: mine", "Docs: ", "Docs: o/r#2")).toBeUndefined();
  expect(refill("Docs: \nMore", "Docs: ", "Docs: o/r#2")).toBeUndefined();
});
