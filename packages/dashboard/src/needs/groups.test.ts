/**
 * Properties of what the Needs-you column shows: every open item is in
 * exactly one place, every permission is in the permissions above the groups,
 * no group is empty, and nothing that isn't open shows.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { Held, HeldKind, HeldState } from "@upkeep/api/held/Schema";
import { CoordinatorId, HeldId } from "@upkeep/api/ids";
import { DateTime, Schema } from "effect";
import { askerOf, needsOf } from "./groups.ts";

const kinds: ReadonlyArray<HeldKind> = [
  "decision",
  "permission",
  "review",
  "failure",
  "output",
  "wiki-change",
  "unowned-session",
  "asks-you",
  "landing",
];

const states: ReadonlyArray<HeldState> = [
  "open",
  "answered",
  "superseded",
  "withdrawn",
];

const general = Schema.decodeUnknownSync(CoordinatorId)("general");

const item = gen
  .record({
    id: gen.int({ min: 0, max: 40 }),
    kind: gen.constantFrom(...kinds),
    state: gen.constantFrom(...states),
  })
  .map((value): Held => ({
    id: Schema.decodeUnknownSync(HeldId)(`held_${value.id}`),
    kind: value.kind,
    coordinator: general,
    title: `Item ${value.id} asks: run it`,
    summary: "run it\nPermission 1",
    choices: [],
    about: {},
    urgent: false,
    area: "personal",
    state: value.state,
    createdAt: DateTime.makeUnsafe(value.id * 1000),
  }));

const list = gen
  .array(item, { minLength: 0, maxLength: 14 })
  .map((items) =>
    items.filter(
      (held, index) =>
        items.findIndex((other) => other.id === held.id) === index,
    ),
  );

propTest(
  "every open item is in exactly one place, permissions first, and nothing closed shows",
  property(list, (items) => {
    const needs = needsOf(items);
    const open = items.filter((held) => held.state === "open");

    const shown = [
      ...needs.permissions,
      ...needs.groups.flatMap((group) => group.items),
    ];

    expect(shown.map((held) => held.id).toSorted()).toEqual(
      open.map((held) => held.id).toSorted(),
    );

    expect(needs.permissions.every((held) => held.kind === "permission")).toBe(
      true,
    );

    expect(
      needs.groups.every(
        (group) =>
          group.items.length > 0 &&
          group.items.every((held) => held.kind !== "permission"),
      ),
    ).toBe(true);
  }),
);

propTest(
  "a permission's asker is what comes before its colon",
  property(item, (held) => {
    expect(askerOf(held)).toBe(`Item ${held.id.replace("held_", "")}`);
  }),
);
