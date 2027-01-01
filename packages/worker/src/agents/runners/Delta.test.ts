/**
 * Properties of a reply assembled from OpenCode's text events: the deltas of
 * a started part add up to what it wrote whatever way they were cut, an
 * ended part takes its full text over, parts read in ordinal order joined by
 * newlines, text for a part whose start wasn't seen isn't shown and names
 * its message until it's read, from where the deltas carry it on, and replies
 * in one message id don't mix with another's.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type * as Wire from "@upkeep/opencode-client/Schema";
import { expect } from "bun:test";
import { type Assembly, apply, empty, seed, textOf, whole } from "./Delta.ts";

const started = (message: string, ordinal: number): Wire.Event => ({
  type: "session.text.started",
  data: { sessionID: "ses_1", assistantMessageID: message, ordinal },
});

const delta = (message: string, ordinal: number, text: string): Wire.Event => ({
  type: "session.text.delta",
  data: {
    sessionID: "ses_1",
    assistantMessageID: message,
    ordinal,
    delta: text,
  },
});

const ended = (message: string, ordinal: number, text: string): Wire.Event => ({
  type: "session.text.ended",
  data: { sessionID: "ses_1", assistantMessageID: message, ordinal, text },
});

const run = (events: ReadonlyArray<Wire.Event>): Assembly =>
  events.reduce((state, event) => apply(state, event).state, empty);

const words = gen.array(gen.constantFrom("a", "bc", " ", "d e", "\n"), {
  maxLength: 8,
});

propTest(
  "the deltas of a started part add up to its text, however they were cut, and the part's end gives its full text",
  property(words, (cuts, cx) => {
    const text = cuts.join("");
    const events = cuts.map((cut) => delta("m", 0, cut));

    expect(textOf(run([started("m", 0), ...events]), "m")).toBe(text);

    // An end takes over, even from a part that lost a delta on the way
    expect(
      textOf(
        run([started("m", 0), ...events.slice(1), ended("m", 0, text)]),
        "m",
      ),
    ).toBe(text);

    cx.collect(cuts.length === 0 ? "empty" : "cut");
  }),
);

propTest(
  "parts read in ordinal order, joined by newlines, whatever order they started in",
  property(
    gen.array(gen.int({ min: 0, max: 4 }), { minLength: 1, maxLength: 5 }),
    (ordinals) => {
      const unique = [...new Set(ordinals)];

      const state = run(
        unique.flatMap((ordinal) => [
          started("m", ordinal),
          delta("m", ordinal, `p${ordinal}`),
        ]),
      );

      expect(textOf(state, "m")).toBe(
        unique
          .toSorted((a, b) => a - b)
          .map((ordinal) => `p${ordinal}`)
          .join("\n"),
      );
    },
  ),
);

propTest(
  "text for a part whose start wasn't seen isn't its message's text and names it, and replies in different messages don't mix",
  property(words, (cuts) => {
    const text = cuts.join("");

    const unseen = run([delta("m", 0, "lost"), ended("m", 1, "lost")]);

    expect(textOf(unseen, "m")).toBe("");
    expect(whole(unseen, "m")).toBe(false);
    expect(apply(empty, delta("m", 0, "x")).message).toBeUndefined();
    expect(apply(empty, delta("m", 0, "x")).missed).toBe("m");
    expect(apply(empty, ended("m", 0, "x")).missed).toBe("m");

    // A later part seen from its start doesn't make up for one joined midway
    expect(whole(run([started("m", 1)]), "m")).toBe(false);
    expect(whole(run([started("m", 0), started("m", 1)]), "m")).toBe(true);
    expect(whole(empty, "m")).toBe(false);

    const state = run([
      started("one", 0),
      started("two", 0),
      ...cuts.map((cut) => delta("one", 0, cut)),
      delta("two", 0, "other"),
    ]);

    expect(textOf(state, "one")).toBe(text);
    expect(textOf(state, "two")).toBe("other");
  }),
);

propTest(
  "a part joined midway, read at any point, goes on from the deltas without losing or doubling a word",
  property(
    gen.int({ min: 1, max: 12 }),
    gen.int({ min: 0, max: 11 }),
    gen.int({ min: 0, max: 11 }),
    gen.int({ min: 0, max: 12 }),
    (count, join, heard, read) => {
      // Words that don't repeat, so there's one place each could be
      const cuts = Array.from({ length: count }, (_, n) => `(${n}) `);
      const text = cuts.join("");
      const from = join % count;
      const before = from + 1 + (heard % (count - from));
      const upTo = from + (read % (count - from + 1));
      const events = cuts.map((cut) => delta("m", 0, cut));

      let state = seed(run(events.slice(from, before)), "m", [
        cuts.slice(0, upTo).join(""),
      ]);

      for (const event of events.slice(before)) {
        expect(text.startsWith(textOf(state, "m"))).toBe(true);
        state = apply(state, event).state;
      }

      expect(textOf(state, "m")).toBe(text);
    },
  ),
);

propTest(
  "an event says which message it changed, and none that aren't about text",
  property(words, (cuts) => {
    const state = run([started("m", 0)]);

    for (const cut of cuts)
      expect(apply(state, delta("m", 0, cut)).message).toBe("m");

    expect(
      apply(state, { type: "session.step.ended", data: { sessionID: "ses_1" } })
        .message,
    ).toBeUndefined();
  }),
);
