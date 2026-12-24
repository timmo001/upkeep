import { expect, test } from "bun:test";
import { Option } from "effect";
import { rangeOf, signed, signedFor } from "./playback.ts";

test("a Range header asks for one part, the whole file, or nothing there is", () => {
  const asked = [
    undefined,
    "bytes=0-1",
    "bytes=10-",
    "bytes=-10",
    "bytes=-500",
    "bytes=90-500",
    "bytes=0-1,4-5",
    "bytes=5-1",
    "items=0-1",
    "bytes=100-",
    "bytes=-0",
  ].map((header) => rangeOf(header, 100));

  expect(asked).toEqual([
    undefined,
    { start: 0, end: 1 },
    { start: 10, end: 99 },
    { start: 90, end: 99 },
    { start: 0, end: 99 },
    { start: 90, end: 99 },
    undefined,
    undefined,
    undefined,
    "unsatisfiable",
    "unsatisfiable",
  ]);
});

test("a signed address opens its own file until it expires, and only as it was made", () => {
  const address = signed("file_a", "tok_sam", 1000);
  const sig = new URLSearchParams(address).get("sig") ?? "";

  const opens = (id: string, query: string, now = 999) =>
    Option.getOrUndefined(signedFor(id, new URLSearchParams(query), now));

  const changed = (name: string, value: string) => {
    const query = new URLSearchParams(address);

    query.set(name, value);

    return `${query}`;
  };

  expect(opens("file_a", address)).toBe("tok_sam");

  expect(
    [
      opens("file_a", address, 1000),
      opens("file_b", address),
      opens("file_a", changed("token", "tok_alex")),
      opens("file_a", changed("expires", "2000")),
      opens("file_a", changed("expires", "1000.0")),
      opens("file_a", changed("sig", "00")),
      opens("file_a", changed("sig", sig.toUpperCase())),
      opens("file_a", changed("sig", `${sig}zz`)),
      opens("file_a", `${address}&token=tok_alex`),
      opens("file_a", `${address}&expires=2000`),
      opens("file_a", `${address}&sig=${sig}`),
    ].filter((opened) => opened !== undefined),
  ).toEqual([]);
});
