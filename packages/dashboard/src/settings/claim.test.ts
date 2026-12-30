/**
 * What the one-time choice of sign-ins offers, the first time and once it has
 * opened again, when the browser in use must be among them.
 */
import { AccessToken } from "@upkeep/api/infra/Schema";
import { expect, test } from "bun:test";
import { DateTime } from "effect";
import { claimable } from "./claim.ts";

const signIn = (id: string, approves?: boolean) =>
  AccessToken.make({
    id,
    name: id,
    scope: "dashboard",
    createdAt: DateTime.makeUnsafe("2026-12-30T12:00:00Z"),
    ...(approves !== undefined && { approves }),
  });

// A sign-in from before this was recorded is left among them once it opens again
const tokens = [
  signIn("old"),
  signIn("laptop", false),
  signIn("phone", false),
  signIn("tv", true),
];

const ids = (claims: boolean, reopened = false) =>
  claimable(tokens, { claims, reopened }).map((token) => token.id);

test("offers the older sign-ins the first time, and every uncounted one once it opens again", () => {
  expect(ids(true)).toEqual(["old"]);
  expect(ids(true, true)).toEqual(["old", "laptop", "phone"]);
  expect(ids(false)).toEqual([]);
});
