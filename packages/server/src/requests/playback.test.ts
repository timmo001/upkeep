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
  const show = signed("file_a", "tok_sam", 1000);
  const save = signed("file_a", "tok_sam", 1000, true);
  const sig = new URLSearchParams(show).get("sig") ?? "";

  const opens = (id: string, address: string, now = 999) =>
    Option.getOrUndefined(signedFor(id, new URLSearchParams(address), now));

  const changed = (address: string, name: string, value?: string) => {
    const query = new URLSearchParams(address);

    if (value === undefined) query.delete(name);
    else query.set(name, value);

    return `${query}`;
  };

  expect([opens("file_a", show), opens("file_a", save)]).toEqual([
    { token: "tok_sam", saves: false },
    { token: "tok_sam", saves: true },
  ]);

  expect(
    [
      opens("file_a", show, 1000),
      opens("file_b", show),
      opens("file_a", changed(show, "token", "tok_alex")),
      opens("file_a", changed(show, "expires", "2000")),
      opens("file_a", changed(show, "expires", "1000.0")),
      opens("file_a", changed(show, "sig", "00")),
      opens("file_a", changed(show, "sig", sig.toUpperCase())),
      opens("file_a", changed(show, "sig", `${sig}zz`)),
      opens("file_a", `${show}&token=tok_alex`),
      opens("file_a", `${show}&expires=2000`),
      opens("file_a", `${show}&sig=${sig}`),
      opens("file_a", `${show}&download=1`),
      opens("file_a", changed(save, "download")),
      opens("file_a", changed(save, "download", "0")),
      opens("file_a", `${save}&download=1`),
    ].filter((opened) => opened !== undefined),
  ).toEqual([]);
});
