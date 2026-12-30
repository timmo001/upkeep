/**
 * The Shepherd view's held fix: a pull request has the open fix held about
 * its number and repository whether or not it's on the sheet, and one that
 * has settled or is about another repository isn't it.
 */
import { expect, test } from "bun:test";
import type { Held } from "@upkeep/api/held/Schema";
import { CoordinatorId, HeldId, RepoSlug } from "@upkeep/api/ids";
import { DateTime } from "effect";
import { heldFixOf } from "./watched.ts";

const held = (fields: Partial<Held> = {}): Held => ({
  id: HeldId.make("held-1"),
  kind: "review",
  coordinator: CoordinatorId.make("home-assistant"),
  title: "Review the fix",
  summary: "A fix is waiting",
  choices: [],
  about: { repo: RepoSlug.make("acme/thing"), number: 7 },
  urgent: false,
  area: "work",
  state: "open",
  createdAt: DateTime.makeUnsafe(0),
  ...fields,
});

test("an open held fix is found for a pull request that isn't an item on the sheet", () => {
  const open = held();

  expect(heldFixOf([open], { repo: "Acme/Thing", number: 7 })).toEqual(open);
});

test("a settled fix, another number, another repository or a pull request with no number has none", () => {
  const items = [held({ state: "answered" })];

  expect(heldFixOf(items, { repo: "acme/thing", number: 7 })).toBeUndefined();

  expect(
    heldFixOf([held()], { repo: "acme/thing", number: 8 }),
  ).toBeUndefined();

  expect(
    heldFixOf([held()], { repo: "acme/other", number: 7 }),
  ).toBeUndefined();

  expect(
    heldFixOf([held()], { repo: "acme/thing", number: null }),
  ).toBeUndefined();
});
