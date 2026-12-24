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

test("a signed address opens its own file until it expires, and only unaltered", () => {
  const address = signed("file_a", "tok_sam", 1000);

  const opens = (id: string, change: Record<string, string>, now = 999) => {
    const query = new URLSearchParams(address);

    for (const [name, value] of Object.entries(change)) query.set(name, value);

    return Option.getOrUndefined(signedFor(id, query, now));
  };

  expect([
    opens("file_a", {}),
    opens("file_a", {}, 1000),
    opens("file_b", {}),
    opens("file_a", { token: "tok_alex" }),
    opens("file_a", { expires: "2000" }),
    opens("file_a", { sig: "00" }),
  ]).toEqual([
    "tok_sam",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});
