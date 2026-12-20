/**
 * The arrow keys on the board, as property tests: a key lands on a card and
 * never leaves the board, up, down, home and end stay in the card's column,
 * left and right go to the next column that has cards on the same row (or its
 * last), and stop at the edge, and with no card to start from the keys that
 * go on land on the first card and the ones that go back on the last.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { boardStep } from "./board.ts";

const boards = gen.tuple(
  gen.array(gen.int({ min: 0, max: 4 }), { minLength: 1, maxLength: 5 }),
  gen.int({ min: 0, max: 30 }),
);

const columnsOf = (sizes: ReadonlyArray<number>) =>
  sizes.map((size, column) =>
    Array.from({ length: size }, (_, row) => `c${column}r${row}`),
  );

propTest(
  "up, down, home and end stay in the card's column and stop at its ends",
  property(boards, ([sizes, at]) => {
    const columns = columnsOf(sizes);
    const cards = columns.flat();
    const from = cards[at % Math.max(cards.length, 1)];

    if (from === undefined) {
      expect(boardStep(columns, undefined, "ArrowDown")).toBeUndefined();

      return;
    }

    const column = columns.find((each) => each.includes(from)) ?? [];
    const row = column.indexOf(from);

    expect(boardStep(columns, from, "ArrowDown")).toEqual(
      column[Math.min(column.length - 1, row + 1)],
    );
    expect(boardStep(columns, from, "ArrowUp")).toEqual(
      column[Math.max(0, row - 1)],
    );
    expect(boardStep(columns, from, "Home")).toEqual(column[0]);
    expect(boardStep(columns, from, "End")).toEqual(column.at(-1));
  }),
);

propTest(
  "left and right land on the next column with cards, on the same row or its last, and stay at the edge",
  property(boards, ([sizes, at]) => {
    const columns = columnsOf(sizes);
    const cards = columns.flat();
    const from = cards[at % Math.max(cards.length, 1)];

    if (from === undefined) return;

    const index = columns.findIndex((each) => each.includes(from));
    const row = columns[index]?.indexOf(from) ?? 0;

    const toward = (step: 1 | -1) => {
      const next = columns
        .map((each, column) => ({ each, column }))
        .filter(
          ({ each, column }) =>
            each.length > 0 && (step === 1 ? column > index : column < index),
        )
        .toSorted((a, b) => step * (a.column - b.column))[0];

      return next === undefined
        ? from
        : next.each[Math.min(row, next.each.length - 1)];
    };

    expect(boardStep(columns, from, "ArrowRight")).toEqual(toward(1));
    expect(boardStep(columns, from, "ArrowLeft")).toEqual(toward(-1));
  }),
);

propTest(
  "with no card to start from, the keys that go on land on the first card and the ones that go back on the last",
  property(boards, ([sizes]) => {
    const columns = columnsOf(sizes);
    const cards = columns.flat();

    for (const key of ["ArrowDown", "ArrowRight"] as const)
      expect(boardStep(columns, undefined, key)).toEqual(cards[0]);

    for (const key of ["ArrowUp", "ArrowLeft"] as const)
      expect(boardStep(columns, undefined, key)).toEqual(cards.at(-1));
  }),
);
