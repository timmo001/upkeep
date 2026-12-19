/**
 * An address typed as a link is kept only when it is a web address: anything
 * that would run or embed when followed (`javascript:`, `data:`) is refused.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { parseLink } from "./link.ts";

propTest(
  "a web address is a link, any other scheme is not",
  property(
    gen.constantFrom(
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "ftp://example.com/x",
      "vbscript:msgbox(1)",
      "not a url",
    ),
    gen.constantFrom(
      "https://example.com/a",
      "http://example.com",
      "  https://example.com/b?c=d#e  ",
    ),
    (refused, accepted) => {
      expect(parseLink("url", refused)).toBeUndefined();
      expect(parseLink("url", accepted)?._tag).toBe("Url");
    },
  ),
);
