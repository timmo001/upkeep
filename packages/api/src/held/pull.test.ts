import { expect, test } from "bun:test";
import { blankProblem, misleadingLinks, refill } from "./pull.ts";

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
