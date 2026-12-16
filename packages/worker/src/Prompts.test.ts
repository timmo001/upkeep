/**
 * Properties of how an Inbox answer reaches OpenCode and how a prompt's
 * reason is read: every choice maps to one reply, a note on a denial reaches
 * the agent, and a reason is never longer than a line's worth or invented.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { Option } from "effect";
import { reasonOf, replyOf } from "./Prompts";

const choices = [
  ["Allow once", "once"],
  ["Always, in upkeep", "always"],
  ["Deny", "reject"],
  ["Deny with a note", "reject"],
] as const;

propTest(
  "each choice maps to its OpenCode decision, and a note rides on a denial only",
  property(
    gen.constantFrom(...choices),
    gen.constantFrom("", "  ", "not that one"),
    ([label, decision], note) => {
      const reply = replyOf({ selected: [label], note });

      expect(Option.isSome(reply)).toBe(true);
      expect(Option.getOrNull(reply)?.decision).toBe(decision);

      const message = Option.getOrNull(reply)?.message;

      expect(message === undefined).toBe(
        decision !== "reject" || note.trim() === "",
      );
    },
  ),
);

propTest(
  "no choice and no note is no answer, and a lone note denies with it",
  property(gen.constantFrom("", " ", "use the other path"), (note) => {
    const reply = replyOf({ selected: [], other: note });

    expect(Option.isSome(reply)).toBe(note.trim() !== "");

    if (note.trim() !== "")
      expect(Option.getOrNull(reply)?.decision).toBe("reject");
  }),
);

propTest(
  "a reason is the request's own message when it has one, and stays short",
  property(gen.string({ maxLength: 600 }), (message) => {
    const reason = reasonOf({ message }, []);

    if (message.trim() === "") expect(reason).toBeNull();
    else expect((reason ?? "").length).toBeLessThanOrEqual(240);
  }),
);

propTest(
  "without a message, the text before the tool call explains it, never text after",
  property(gen.constantFrom("before", "after"), (where) => {
    const parts =
      where === "before"
        ? [
            { type: "text", text: "Pushing the fix" },
            { type: "tool", id: "t1", name: "shell" },
          ]
        : [
            { type: "tool", id: "t1", name: "shell" },
            { type: "text", text: "Pushing the fix" },
          ];

    const reason = reasonOf({ source: { messageID: "m", id: "t1" } }, parts);

    expect(reason).toBe(where === "before" ? "Pushing the fix" : null);
  }),
);
