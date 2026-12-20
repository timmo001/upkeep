/**
 * What a tool call hands the binary: a message to a coordinator carries the
 * session it was called from, over any the agent gave, and no other tool does.
 */
import { expect, test } from "bun:test";
import { inputOf } from "./upkeep";

const send = { tag: "coordinators.send", empty: false, fixed: {} };

test("a message to a coordinator is stamped with the calling session, over the agent's own", () => {
  expect(
    inputOf(
      send,
      { kind: "fyi", from: "kestrel", to: "kestrel", session: "ses_other" },
      "ses_mine",
    ),
  ).toEqual({
    kind: "fyi",
    from: "kestrel",
    to: "kestrel",
    session: "ses_mine",
  });
});

test("another tool gets the agent's input and its fixed fields, and no session", () => {
  const answer = {
    tag: "held.answer",
    empty: false,
    fixed: { from: "session" },
  };

  expect(inputOf(answer, { held: "held_1" }, "ses_mine")).toEqual({
    held: "held_1",
    from: "session",
  });
  expect(inputOf({ ...answer, empty: true }, {}, "ses_mine")).toBeNull();
});
