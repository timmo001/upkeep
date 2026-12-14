/**
 * A pasted link code carries the secret that pairs Upkeep with an Inbox, so
 * it may only ever be sent to a tailnet name over https, as Plannotator
 * itself allows.
 */
import { expect, test } from "bun:test";
import { Option } from "effect";
import { parseOffer } from "./Inbox";

const link = (tailnet?: string) =>
  `plannotator://link?v=1&id=ibx_01ABC&name=laptop${
    tailnet === undefined ? "" : `&tailnet=${tailnet}`
  }&secret=s3cret&code=123456`;

test("a link code's tailnet door is taken over https for a ts.net name only", () => {
  expect(
    Option.getOrNull(parseOffer(link("laptop.example.ts.net:8443"))),
  ).toEqual({
    id: "ibx_01ABC",
    name: "laptop",
    tailnet: "https://laptop.example.ts.net:8443",
    secret: "s3cret",
  });

  for (const elsewhere of ["evil.example.com:8443", "100.64.0.1:8443"]) {
    expect(Option.getOrNull(parseOffer(link(elsewhere)))?.tailnet).toBeNull();
  }

  expect(Option.getOrNull(parseOffer(link()))?.tailnet).toBeNull();
});

test("anything but a whole link code is turned down", () => {
  for (const pasted of [
    "123456",
    "https://laptop.example.ts.net:8443/",
    "plannotator://pair?v=1&id=ibx_01ABC&secret=s3cret",
    "plannotator://link?v=2&id=ibx_01ABC&secret=s3cret",
    "plannotator://link?v=1&id=ibx_01ABC",
  ]) {
    expect(Option.isNone(parseOffer(pasted))).toBe(true);
  }
});
