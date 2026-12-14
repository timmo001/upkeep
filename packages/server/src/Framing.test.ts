/** Tests for reading framing rules from response headers. */
import { describe, expect, test } from "bun:test";
import { allowsFraming } from "./Framing";

describe("allowsFraming", () => {
  test("allows a page that says nothing", () => {
    expect(allowsFraming({})).toBe(true);
  });

  test("refuses X-Frame-Options and a closed frame-ancestors", () => {
    expect(allowsFraming({ "x-frame-options": "DENY" })).toBe(false);
    expect(
      allowsFraming({
        "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
      }),
    ).toBe(false);
  });

  test("allows a frame-ancestors that lists any site", () => {
    expect(
      allowsFraming({ "content-security-policy": "frame-ancestors *" }),
    ).toBe(true);
  });
});
