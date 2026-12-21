/**
 * Property tests of how an inbound answer's words become a held answer: a
 * verdict only ever stands for a choice the item has (Approve for `approve`,
 * feedback for one of the ways of sending the change back, the item's
 * recommendation first), and an answer splits into the pick on its first line
 * and the note after it, without losing either.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { choiceOfVerdict, splitAnswer } from "./answer.ts";

const ids = ["approve", "send-back", "revise-resume", "rework", "drop"];

const choicesSpec = gen.record({
  has: gen.array(gen.constantFrom(...ids), { maxLength: 5 }),
  recommendation: gen.option(gen.constantFrom(...ids)),
});

propTest(
  "Approve is approve when the item has it, and Send feedback is a choice the item has that sends the change back",
  property(choicesSpec, ({ has, recommendation }) => {
    const choices = has.map((id) => ({ id }));
    const wanted = recommendation ?? undefined;

    expect(choiceOfVerdict("approved", choices, wanted)).toBe(
      has.includes("approve") ? "approve" : undefined,
    );

    const feedback = choiceOfVerdict("changes_requested", choices, wanted);

    if (feedback !== undefined) {
      expect(has).toContain(feedback);
      expect([
        "send-back",
        "revise-resume",
        "rework",
        "revise-fresh",
      ]).toContain(feedback);
    }

    if (
      wanted !== undefined &&
      wanted !== "approve" &&
      wanted !== "drop" &&
      has.includes(wanted)
    )
      expect(feedback).toBe(wanted);

    expect(choiceOfVerdict("something else", choices, wanted)).toBeUndefined();
  }),
);

propTest(
  "an answer's pick and note are its first line and the rest",
  property(
    gen.record({
      pick: gen.constantFrom("Approve", "Send back", "Drop"),
      note: gen.option(gen.constantFrom("smaller", "two\nlines")),
    }),
    ({ pick, note }) => {
      const value = note == null ? pick : `${pick}\n\n${note}`;

      expect(splitAnswer(value)).toEqual({ pick, note: note ?? "" });
    },
  ),
);
