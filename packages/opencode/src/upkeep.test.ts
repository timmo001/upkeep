/**
 * What a tool call hands the binary: a message to a coordinator, an answer
 * recorded for him or a pull-back of a held item carries the session it was
 * called from, over any the agent gave, and no other tool does.
 */
import { expect, test } from "bun:test";
import { inputOf } from "./upkeep";

const send = { tag: "coordinators.send", empty: false, fixed: {} };

test("a pull-back of a held item is stamped with the calling session and by system, over the agent's own", () => {
  expect(
    inputOf(
      { tag: "held.withdraw", empty: false, fixed: { by: "system" } },
      { held: "held_1", reason: "Done", by: "him", session: "ses_other" },
      "ses_mine",
    ),
  ).toEqual({
    held: "held_1",
    reason: "Done",
    by: "system",
    session: "ses_mine",
  });
});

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

test("an answer recorded for him is stamped with the calling session and from session", () => {
  const answer = {
    tag: "held.answer",
    empty: false,
    fixed: { from: "session" },
  };

  expect(
    inputOf(answer, { held: "held_1", from: "dashboard" }, "ses_mine"),
  ).toEqual({
    held: "held_1",
    from: "session",
    session: "ses_mine",
  });
});

test("another tool gets the agent's input and its fixed fields, and no session", () => {
  const update = { tag: "work.update", empty: false, fixed: {} };

  expect(inputOf(update, { work: "work_1" }, "ses_mine")).toEqual({
    work: "work_1",
  });
  expect(inputOf({ ...update, empty: true }, {}, "ses_mine")).toBeNull();
});
