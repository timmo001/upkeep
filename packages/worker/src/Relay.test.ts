/**
 * How the worker's channel slices an answer too big for one frame to the
 * server, such as a moving checkout's pack: the pieces join back to exactly
 * what was sent, none is longer than asked, and none splits a character, so
 * each encodes on its own as it was.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { slicesOf } from "./Relay";

/** Text with plenty of characters outside the BMP, which take two units. */
const textGen = gen
  .array(gen.constantFrom("a", "{", "é", "😀", "🧭", "\n", '"'), {
    minLength: 0,
    maxLength: 40,
  })
  .map((chars) => chars.join(""));

propTest(
  "an answer's slices join back to it, each short enough and whole",
  property(textGen, gen.int({ min: 2, max: 6 }), (text, length, cx) => {
    cx.collect(text.length > length ? "sliced" : "one piece");

    const pieces = slicesOf(text, length);

    expect(pieces.join("")).toBe(text);

    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(length);
      // A piece encodes and decodes as itself: no half of a pair at either end
      expect(new TextDecoder().decode(new TextEncoder().encode(piece))).toBe(
        piece,
      );
    }

    expect(pieces.slice(0, -1).every((piece) => piece.length > 0)).toBe(true);
  }),
);
