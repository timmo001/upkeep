/**
 * Unit tests for dashboard capture helpers: URL query and PWA share-target
 * parsing, non-destructive draft merging, and tracked repo restoration.
 */
import { describe, expect, test } from "bun:test";
import {
  appendCaptureText,
  parseCaptureQuery,
  prefillFromShare,
  restoreCaptureRepo,
} from "./capture.ts";

describe("parseCaptureQuery", () => {
  test("parses plain query parameters and deduplicates repeated URLs", () => {
    const parsed = parseCaptureQuery(
      "?title=Interesting+article&text=Read+https%3A%2F%2Fexample.com&url=https%3A%2F%2Fexample.com&repo=timmo001%2Fupkeep",
    );

    expect(parsed).toEqual({
      title: "Interesting article",
      text: "Interesting article\nRead https://example.com",
      repo: "timmo001/upkeep",
    });
  });

  test("parses Groundwork PWA share-* query parameters", () => {
    const parsed = parseCaptureQuery(
      "?share-title=Release&share-url=https%3A%2F%2Fgithub.com%2Ftimmo001%2Fupkeep",
    );

    expect(parsed).toEqual({
      title: "Release",
      text: "Release\nhttps://github.com/timmo001/upkeep",
      repo: "",
    });
  });

  test("handles empty query string", () => {
    expect(parseCaptureQuery("")).toEqual({ text: "", title: "", repo: "" });
  });
});

describe("prefillFromShare", () => {
  test("converts a Groundwork Share payload into a CapturePrefill", () => {
    expect(
      prefillFromShare({
        title: "Docs",
        url: "https://upkeep.timmo.dev",
      }),
    ).toEqual({
      title: "Docs",
      text: "Docs\nhttps://upkeep.timmo.dev",
      repo: "",
    });
  });
});

describe("appendCaptureText", () => {
  test("appends incoming text after a blank line without overwriting existing draft", () => {
    expect(appendCaptureText("Existing note", "https://example.com")).toBe(
      "Existing note\n\nhttps://example.com",
    );
  });

  test("sets text directly when existing draft is blank", () => {
    expect(appendCaptureText("   ", "Fresh share")).toBe("Fresh share");
  });

  test("does not duplicate text already present in the draft", () => {
    expect(
      appendCaptureText(
        "Look at https://example.com later",
        "https://example.com",
      ),
    ).toBe("Look at https://example.com later");
  });
});

describe("restoreCaptureRepo", () => {
  test("restores saved repo only when it is still tracked", () => {
    const repos = ["timmo001/upkeep", "timmo001/dotfiles"];

    expect(restoreCaptureRepo("timmo001/upkeep", repos)).toBe(
      "timmo001/upkeep",
    );
    expect(restoreCaptureRepo("timmo001/deleted", repos)).toBe("");
    expect(restoreCaptureRepo("", repos)).toBe("");
  });
});
