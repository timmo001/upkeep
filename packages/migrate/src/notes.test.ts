/**
 * The standing notes' wiki shape on sample notes from the old Upkeep: bare
 * `<word>` and bare URLs are escaped the way the vault's markdownlint wants
 * (MD033, MD034) and escaping twice changes nothing; a note is a list item,
 * and each scope lands on its coordinator's page under its own entry.
 */
import { describe, expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { escapeNote, noteList, placeNote } from "./notes.ts";

describe("escapeNote", () => {
  test("puts a bare placeholder in a code span", () => {
    expect(escapeNote("Run it for the <platform> you build")).toBe(
      "Run it for the `<platform>` you build",
    );
  });

  test("keeps a run of placeholders in one code span", () => {
    expect(escapeNote("Pin as <pkg>@<version> in renovate.json")).toBe(
      "Pin as `<pkg>@<version>` in renovate.json",
    );
  });

  test("makes a bare URL an autolink and leaves its trailing stop outside", () => {
    expect(
      escapeNote(
        "Add the remote from https://flathub.org/repo/flathub.flatpakrepo.",
      ),
    ).toBe(
      "Add the remote from <https://flathub.org/repo/flathub.flatpakrepo>.",
    );
  });

  test("leaves code spans, autolinks and links as they are", () => {
    const text =
      "Use `<repo>` and <https://example.com/a> and [docs](https://example.com/b)";

    expect(escapeNote(text)).toBe(text);
  });

  const words = gen.constantFrom(
    "plain",
    "<repo>",
    "`<pkg>`",
    "https://example.com/x",
    "<https://example.com/y>",
    "a<b>c",
    "(https://example.com/z)",
    "end.",
  );

  propTest(
    "escaping a note twice changes nothing, and no bare tag or URL is left outside a code span",
    property(gen.array(words, { minLength: 1, maxLength: 6 }), (parts) => {
      const once = escapeNote(parts.join(" "));

      expect(escapeNote(once)).toBe(once);

      const outside = once
        .split(/(`[^`\n]*`)/)
        .filter((_part, index) => index % 2 === 0)
        .join("");

      expect(outside).not.toMatch(/<\/?(?![A-Za-z][A-Za-z0-9+.-]*:)[A-Za-z]/);
      expect(outside).not.toMatch(/(?<![<(\w])https?:\/\//);
    }),
  );
});

describe("noteList", () => {
  test("is a list with each note's first letter capitalised and a long note indented", () => {
    expect(
      noteList([
        "when a Docs drift failure appears, re-run it",
        "two lines\nof one note",
      ]),
    ).toBe(
      "- When a Docs drift failure appears, re-run it\n- Two lines\n  of one note",
    );
  });
});

describe("placeNote", () => {
  test("puts a repository's notes under its slug on its owner's page", () => {
    expect(
      placeNote("timmo001/kestrel", "timmo001/kestrel", "kestrel"),
    ).toEqual({ coordinator: "kestrel", heading: "timmo001/kestrel" });
  });

  test("puts Upkeep's own scope on its page and the rest on General's, under Coordination", () => {
    expect(placeNote("upkeep", undefined, "")).toEqual({
      coordinator: "upkeep",
      heading: "Coordination",
    });

    for (const scope of ["coordinator", "attention", "other"])
      expect(placeNote(scope, undefined, "")).toEqual({
        coordinator: "general",
        heading: "Coordination",
      });
  });
});
