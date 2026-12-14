/** Tests for the names link tabs give links. */
import { describe, expect, test } from "bun:test";
import { linkLabel } from "./link-names";

describe("linkLabel", () => {
  test("names GitHub issues, pull requests and runs", () => {
    expect(linkLabel("https://github.com/timmo001/upkeep/issues/122")).toBe(
      "timmo001/upkeep#122",
    );
    expect(linkLabel("https://github.com/timmo001/upkeep/pull/9/files")).toBe(
      "timmo001/upkeep#9",
    );
    expect(
      linkLabel("https://github.com/timmo001/upkeep/actions/runs/55"),
    ).toBe("timmo001/upkeep run 55");
  });

  test("names other pages by host and path", () => {
    expect(linkLabel("https://example.com/")).toBe("example.com");
    expect(linkLabel("https://example.com/a/b")).toBe("example.com/a/b");
  });
});
