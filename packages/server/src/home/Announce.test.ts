/** Which servers announce themselves: an https address, and not turned off. */
import { expect, test } from "bun:test";
import { announcementOf } from "./Announce.ts";

const of = (publicUrl: string, announce = true) =>
  announcementOf({ publicUrl, announce });

test("only an https address is announced, and only while it's on", () => {
  expect(of("https://upkeep.example")).toEqual({
    url: "https://upkeep.example",
    port: 443,
  });
  expect(of("https://upkeep.example:8443")?.port).toBe(8443);
  expect(of("http://upkeep.example")).toBeUndefined();
  expect(of("")).toBeUndefined();
  expect(of("https://upkeep.example", false)).toBeUndefined();
});
