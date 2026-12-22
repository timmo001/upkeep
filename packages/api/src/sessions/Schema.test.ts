/**
 * Properties of the rules the session schemas encode: a message's text may be
 * empty only when files come with it, and the context use is a percentage.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Schema } from "effect";
import { ContextPct, Say } from "./Schema.ts";

propTest(
  "a message's text may be empty only when files come with it",
  property(
    gen.record({
      text: gen.constantFrom("", "hello"),
      attached: gen.bool(),
    }),
    ({ text, attached }) => {
      expect(
        Schema.is(Say)({
          key: "k",
          session: "ses_1",
          text,
          ...(attached && { files: [`file_${"0".repeat(26)}`] }),
        }),
      ).toBe(text !== "" || attached);
    },
  ),
);

propTest(
  "the context use is a whole percentage from 0 to 100",
  property(gen.int({ min: -5, max: 105 }), (pct) => {
    expect(Schema.is(ContextPct)(pct)).toBe(pct >= 0 && pct <= 100);
  }),
);
