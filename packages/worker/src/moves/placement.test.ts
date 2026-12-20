/**
 * How a session's info follows it to another machine, as properties: the move
 * is always tagged and read back, a Herdr marking becomes a headless one and
 * every other field of the marking and of the info is kept, a session with
 * no marking of Upkeep's gains none, and doing it twice changes nothing more.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { movedOf, retarget, wasArchived } from "./placement.ts";

const word = gen.stringOf(gen.constantFrom(..."abcXYZ019-_".split("")), {
  minLength: 1,
  maxLength: 8,
});

const runner = gen.constantFrom("herdr", "headless");

propTest(
  "a move tags the session, a Herdr marking turns headless, and nothing else changes",
  property(word, word, word, runner, (move, title, key, was) => {
    const info = {
      id: "ses_1",
      title,
      metadata: { upkeep: { key, runner: was, role: "builder" }, other: 1 },
    };

    const followed = retarget(info, move);

    expect(movedOf(followed["metadata"])).toBe(move);
    expect(followed["id"]).toBe("ses_1");
    expect(followed["title"]).toBe(title);

    expect(followed["metadata"]).toEqual({
      upkeep: { key, runner: "headless", role: "builder" },
      other: 1,
      upkeepMoved: move,
    });

    expect(retarget(followed, move)).toEqual(followed);
  }),
);

propTest(
  "a session with no marking of Upkeep's is tagged without gaining one",
  property(word, gen.bool(), (move, hasMetadata) => {
    const followed = retarget(
      hasMetadata ? { id: "ses_1", metadata: { note: "x" } } : { id: "ses_1" },
      move,
    );

    expect(movedOf(followed["metadata"])).toBe(move);
    expect(JSON.stringify(followed)).not.toContain('"upkeep":');
  }),
);

propTest(
  "a session is read as archived exactly when its time says when",
  property(gen.bool(), gen.int({ min: 0, max: 1_000_000 }), (archived, at) => {
    expect(
      wasArchived({
        time: archived ? { created: 1, archived: at } : { created: 1 },
      }),
    ).toBe(archived);
  }),
);
