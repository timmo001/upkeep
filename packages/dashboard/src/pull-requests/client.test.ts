/**
 * The change feed's reading, as a property test: a stream cut into chunks
 * anywhere gives the same events as the whole of it read at once, with what
 * is still arriving left over until its blank line comes.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { parseEvents, type Sent } from "./client.ts";

const eventGen = gen
  .tuple(
    gen.constantFrom("change", "message", "ping"),
    gen
      .string({ minLength: 1, maxLength: 12 })
      .map((text) => text.replaceAll(/[\r\n:]/g, "x")),
  )
  .map(([event, data]) => `event: ${event}\ndata: ${data}\n\n`);

const readInChunks = (text: string, cuts: ReadonlyArray<number>) => {
  const points = [
    ...new Set(cuts.map((cut) => cut % (text.length + 1))),
  ].toSorted((a, b) => a - b);

  const events: Array<Sent> = [];
  let rest = "";
  let from = 0;

  for (const point of [...points, text.length]) {
    const read = parseEvents(rest, text.slice(from, point));

    events.push(...read.events);
    rest = read.rest;
    from = point;
  }

  return { events, rest };
};

propTest(
  "a feed cut into chunks anywhere reads as the feed read whole",
  property(
    gen.array(eventGen, { maxLength: 6 }),
    gen.array(gen.int({ min: 0, max: 400 }), { maxLength: 6 }),
    (blocks, cuts) => {
      const text = blocks.join("");
      const whole = parseEvents("", text);

      expect(readInChunks(text, cuts)).toEqual({
        events: [...whole.events],
        rest: whole.rest,
      });
      expect(whole.rest).toEqual("");
      expect(whole.events.length).toEqual(blocks.length);
    },
  ),
);

propTest(
  "an event not finished yet waits in what is left over",
  property(eventGen, gen.int({ min: 1, max: 40 }), (block, cut) => {
    const part = block.slice(0, Math.min(cut, block.length - 1));
    const read = parseEvents("", part);

    expect(read.events).toEqual([]);
    expect(read.rest).toEqual(part);
  }),
);
