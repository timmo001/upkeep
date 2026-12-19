/**
 * Properties of what Decisions shows: applying the stream's changes one by
 * one gives the server's `HeldOrder` of the final state, and no superseded,
 * withdrawn or answered item is ever visible, whatever the split and
 * coordinator filter.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { heldOrder } from "@upkeep/api/held/order";
import type { Held, HeldKind, HeldState } from "@upkeep/api/held/Schema";
import { CoordinatorId, HeldId } from "@upkeep/api/ids";
import { DateTime, Schema } from "effect";
import { patched } from "../search/patched.ts";
import { applyHeld, defaultSplit, visible, type Split } from "./view.ts";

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

const coordinators = [
  general,
  Schema.decodeUnknownSync(CoordinatorId)("upkeep"),
  Schema.decodeUnknownSync(CoordinatorId)("kestrel"),
];

const splits: ReadonlyArray<Split> = ["personal", "work", "all"];

interface Row {
  readonly id: number;
  readonly kind: HeldKind;
  readonly state: HeldState;
  readonly urgent: boolean;
  readonly area: "personal" | "work";
  readonly coordinator: number;
  readonly age: number;
}

const rows = gen.record({
  id: gen.int({ min: 0, max: 5 }),
  kind: gen.constantFrom(...kinds),
  state: gen.constantFrom(...states),
  urgent: gen.bool(),
  area: gen.constantFrom("personal" as const, "work" as const),
  coordinator: gen.int({ min: 0, max: coordinators.length - 1 }),
  age: gen.int({ min: 0, max: 4 }),
});

const toHeld = (value: Row): Held => ({
  id: Schema.decodeUnknownSync(HeldId)(`held_${value.id}`),
  kind: value.kind,
  coordinator: coordinators[value.coordinator] ?? general,
  title: `Item ${value.id}`,
  summary: "",
  choices: [],
  about: {},
  urgent: value.urgent,
  area: value.area,
  state: value.state,
  createdAt: DateTime.makeUnsafe(value.age * 1000),
});

const item = rows.map(toHeld);

const loaded = gen
  .array(item, { minLength: 0, maxLength: 6 })
  .map((list) =>
    list
      .filter(
        (held, index) =>
          list.findIndex((other) => other.id === held.id) === index,
      )
      .map((held): Held => patched(held, { state: "open" as const })),
  );

const changes = gen.array(item, { minLength: 0, maxLength: 14 });

propTest(
  "applying the changes one by one is the held order of the final state",
  property(loaded, changes, (start, stream) => {
    const applied = stream.reduce(applyHeld, heldOrder(start));

    const latest = new Map<Held["id"], Held>();

    for (const held of [...start, ...stream]) latest.set(held.id, held);

    const expected = heldOrder(
      [...latest.values()].filter((held) => held.state === "open"),
    );

    expect(applied.map((held) => held.id)).toEqual(
      expected.map((held) => held.id),
    );
  }),
);

propTest(
  "no superseded, withdrawn or answered item is ever visible, under any filter",
  property(
    gen.array(item, { minLength: 0, maxLength: 12 }),
    gen.constantFrom<Split | undefined>(undefined, ...splits),
    gen.option(gen.int({ min: 0, max: coordinators.length - 1 })),
    gen.bool(),
    gen.bool(),
    (items, split, only, follows, working) => {
      const coordinator =
        only === null ? undefined : (coordinators[only] ?? general);

      const shown = visible(
        items,
        { split, coordinator },
        { follows, working },
      );

      const wanted = split ?? defaultSplit({ follows, working });

      for (const held of shown) {
        expect(held.state).toBe("open");

        if (coordinator !== undefined)
          expect(held.coordinator).toBe(coordinator);

        if (wanted !== "all") expect(held.area).toBe(wanted);
      }
    },
  ),
);

propTest(
  "closing an item that isn't in the list hands the same list back",
  property(loaded, item, (start, change) => {
    const list = heldOrder(start);
    const present = list.some((held) => held.id === change.id);

    if (!present && change.state !== "open")
      expect(applyHeld(list, change)).toBe(list);
  }),
);
