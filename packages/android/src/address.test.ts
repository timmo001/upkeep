/**
 * The address page's address handling: an address as typed keeps its path,
 * gains `https://` when it has no scheme, is refused with any scheme but
 * http and https, and loses its search and hash; and the pairing route it
 * redeems a code at is the server's, under the address's own path.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { pairingPaths } from "../../api/src/protocol.ts";
import { completePairingPath, readAddress } from "./address.ts";

test("an address keeps its path, ending in a slash", () => {
  expect(readAddress("https://example.com")?.href).toBe("https://example.com/");
  expect(readAddress("https://example.com/upkeep")?.href).toBe(
    "https://example.com/upkeep/",
  );
  expect(readAddress("https://example.com/a/b/")?.href).toBe(
    "https://example.com/a/b/",
  );
  expect(readAddress("  https://example.com:8443/up  ")?.href).toBe(
    "https://example.com:8443/up/",
  );
});

test("a missing scheme becomes https, and http is kept", () => {
  expect(readAddress("example.com")?.href).toBe("https://example.com/");
  expect(readAddress("192.0.2.10:8080/upkeep")?.href).toBe(
    "https://192.0.2.10:8080/upkeep/",
  );
  expect(readAddress("http://example.local:3000")?.href).toBe(
    "http://example.local:3000/",
  );
});

test("any other scheme, or nothing, isn't an address", () => {
  for (const typed of [
    "",
    "   ",
    "ftp://example.com",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "intent://example.com#Intent;end",
    "https://",
  ])
    expect(readAddress(typed)).toBeUndefined();
});

test("the search and hash are emptied", () => {
  expect(readAddress("https://example.com/up?sheet=abc#top")?.href).toBe(
    "https://example.com/up/",
  );
});

propTest(
  "whatever path, search and hash are typed, only the path is kept, under a trailing slash",
  property(
    gen.array(gen.constantFrom("a", "up-keep", "x.y", "42"), {
      minLength: 0,
      maxLength: 3,
    }),
    gen.option(gen.constantFrom("sheet=1", "a=b&c=d"), { nil: undefined }),
    gen.option(gen.constantFrom("top", "x/y"), { nil: undefined }),
    gen.bool(),
    (segments, search, hash, slash) => {
      const path = segments.join("/");

      const typed = `https://example.com/${path}${slash && path !== "" ? "/" : ""}${search === undefined ? "" : `?${search}`}${hash === undefined ? "" : `#${hash}`}`;

      const address = readAddress(typed);

      expect(address?.search).toBe("");
      expect(address?.hash).toBe("");
      expect(address?.pathname).toBe(path === "" ? "/" : `/${path}/`);
    },
  ),
);

test("a pairing code is redeemed at the server's route, under the address's path", () => {
  expect(`/${completePairingPath}`).toBe(pairingPaths.complete);
  expect(
    new URL(completePairingPath, readAddress("https://example.com/upkeep"))
      .href,
  ).toBe("https://example.com/upkeep/api/pairing/complete");
});
