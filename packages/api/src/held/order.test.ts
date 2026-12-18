/**
 * Properties of the held order, which the server's `list` and the dashboard's
 * Decisions both rely on: closed items never show, urgent comes first, a
 * group runs oldest first with open before answered, and the order doesn't
 * depend on the order the items arrive in.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { DateTime, Schema } from "effect";
import { CoordinatorId, HeldId } from "../ids.ts";
import { heldOrder } from "./order.ts";
import type { Held, HeldKind, HeldState } from "./Schema.ts";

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

const asks: ReadonlySet<HeldKind> = new Set([
  "decision",
  "permission",
  "review",
  "asks-you",
  "wiki-change",
  "unowned-session",
]);

const coordinator = Schema.decodeUnknownSync(CoordinatorId)("general");

const itemsGen = gen
  .array(
    gen.record({
      kind: gen.constantFrom(...kinds),
      state: gen.constantFrom(...states),
      urgent: gen.bool(),
      age: gen.int({ min: 0, max: 4 }),
      key: gen.int({ min: 0, max: 100 }),
    }),
    { minLength: 0, maxLength: 12 },
  )
  .map((rows) =>
    rows.map((row, index) => ({
      key: row.key,
      item: {
        id: Schema.decodeUnknownSync(HeldId)(`held_${index}`),
        kind: row.kind,
        coordinator,
        title: `Item ${index}`,
        summary: "",
        choices: [],
        about: {},
        urgent: row.urgent,
        area: "personal",
        state: row.state,
        createdAt: DateTime.makeUnsafe(row.age * 1000),
      } satisfies Held,
    })),
  );

const group = (item: Held) => (item.urgent ? 0 : asks.has(item.kind) ? 1 : 2);

propTest(
  "superseded and withdrawn items never appear, and nothing else is dropped",
  property(itemsGen, (rows) => {
    const items = rows.map((row) => row.item);
    const ordered = heldOrder(items);

    for (const item of ordered)
      expect(["open", "answered"]).toContain(item.state);

    expect(ordered.length).toBe(
      items.filter((item) => item.state === "open" || item.state === "answered")
        .length,
    );
  }),
);

propTest(
  "every urgent item comes before every non-urgent one, and asks come before the rest",
  property(itemsGen, (rows) => {
    const groups = heldOrder(rows.map((row) => row.item)).map(group);

    expect(groups).toEqual(groups.toSorted((a, b) => a - b));
  }),
);

propTest(
  "within a group open items come first and each run goes oldest first",
  property(itemsGen, (rows) => {
    const ordered = heldOrder(rows.map((row) => row.item));

    for (const [index, item] of ordered.entries()) {
      const previous = ordered[index - 1];

      if (previous === undefined || group(previous) !== group(item)) continue;

      if (previous.state !== item.state) {
        expect(previous.state).toBe("open");
        continue;
      }

      expect(DateTime.toEpochMillis(previous.createdAt)).toBeLessThanOrEqual(
        DateTime.toEpochMillis(item.createdAt),
      );
    }
  }),
);

propTest(
  "the order is the same for any shuffle of the input",
  property(itemsGen, (rows) => {
    const shuffled = rows.toSorted((a, b) => a.key - b.key);

    expect(heldOrder(shuffled.map((row) => row.item)).map((i) => i.id)).toEqual(
      heldOrder(rows.map((row) => row.item)).map((i) => i.id),
    );
  }),
);
