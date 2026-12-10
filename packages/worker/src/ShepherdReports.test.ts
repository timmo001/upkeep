/** How Shepherd's Inbox messages read, and how your answers to held fixes are taken. */
import type { Api, Domain } from "@upkeep/api";
import { expect, test } from "bun:test";
import { Option } from "effect";
import { bodyOf, choicesOf, decisionOf, settledText } from "./ShepherdReports";

const pr = {
  id: "01PR",
  repo: "me/app",
  number: 7,
  branch: "tidy",
  title: "Tidy the menu",
  setting: "standard",
  override: null,
  hours: null,
  state: "watching",
  stopped: null,
  heldBy: null,
  heldAt: null,
  theirs: false,
  confirm: false,
  session: null,
  exported: false,
  thread: null,
  machine: null,
  reportThread: null,
  head: null,
  base: "main",
  stack: null,
  fork: null,
  forkWorker: null,
  attempts: 0,
  readMark: null,
  readAt: null,
  stale: false,
  lastEvent: null,
  waiting: 0,
  addedAt: 1,
  updatedAt: 1,
} satisfies Domain.ShepherdPr;

const fix = (
  outcome: Domain.ShepherdOutcome,
  commit: string | null,
): Api.ShepherdReport => {
  const one = layer(outcome, commit);

  return { ...one, layers: [one] };
};

const layer = (
  outcome: Domain.ShepherdOutcome,
  commit: string | null,
  on: Domain.ShepherdPr = pr,
) =>
  ({
    pr: on,
    fix: {
      run: "01RUN",
      pr: on.id,
      worker: "station",
      state: "done",
      row: "Check fix that changes behaviour",
      outcome,
      summary: "Fixed the failing test.\n\nThe menu now closes on Escape.",
      from: "aaaaaaa1",
      commit,
      pushed: outcome === "ship" || outcome === "show",
      evidence: "Ran the menu tests",
      agent: "openai/gpt-5#high",
      at: 1,
      endedAt: 2,
      reported: null,
      answer: null,
      note: null,
      settled: null,
      settledNote: null,
      talk: [],
      talked: false,
    },
    events: [],
  }) satisfies Api.ShepherdReport["layers"][number];

test("a held fix asks the question that fits what it can do", () => {
  expect(choicesOf(fix("ask", "bbbbbbb2").fix)).toEqual([
    "Approve",
    "Send back",
    "Drop",
  ]);
  expect(choicesOf(fix("ask", null).fix)).toEqual([
    "Agree, change nothing",
    "Send back",
  ]);
  expect(choicesOf(fix("follow-up", null).fix)).toEqual([
    "Fix it here",
    "Leave it",
  ]);

  const asked = bodyOf(fix("ask", "bbbbbbb2"), { text: "+ a", more: 0 });

  expect(asked).toContain(
    "### Ask: [me/app#7](https://github.com/me/app/pull/7)",
  );
  expect(asked).toContain("Push this fix to me/app#7?");
  expect(asked).toContain("- [ ] Approve");
  expect(asked).toContain("````diff\n+ a\n````");
});

test("a stack's held fix is one message, with a line for each layer and one question", () => {
  const above = { ...pr, id: "01UP", number: 8, branch: "tidy-more" };
  const bottom = layer("ask", null);
  const top = layer("ask", "ddddddd4", above);

  const asked = bodyOf(
    { ...bottom, layers: [bottom, top] },
    { text: "+ c", more: 0 },
  );

  expect(asked).toContain("### Ask: me/app stack #7, #8");
  expect(asked).toContain(
    "- [me/app#7](https://github.com/me/app/pull/7): unchanged",
  );
  expect(asked).toContain(
    "- [me/app#8](https://github.com/me/app/pull/8): held [ddddddd](https://github.com/me/app/commit/ddddddd4)",
  );
  expect(asked).toContain(
    "Push this fix to every layer of me/app stack #7, #8?",
  );
  expect(asked).toContain("- [ ] Approve");
  expect(asked.match(/:::question/g)).toHaveLength(1);
});

test("a ship is one line, and a show carries its diff, what it checked and its model", () => {
  const shipped = bodyOf(fix("ship", "ccccccc3"), null);

  expect(shipped).toBe(
    "**Shipped** to [me/app#7](https://github.com/me/app/pull/7): [ccccccc](https://github.com/me/app/commit/ccccccc3) · `openai/gpt-5#high`. Fixed the failing test.",
  );

  const shown = bodyOf(fix("show", "ccccccc3"), { text: "+ b", more: 12 });

  expect(shown).toContain("### Show:");
  expect(shown).toContain(
    "**Checked:** Ran the menu tests · **Agent:** `openai/gpt-5#high`",
  );
  expect(shown).toContain("12 more lines are in the attached patch.");
  expect(shown).not.toContain(":::question");
});

test("only a plain Approve pushes; a note on its own sends the fix back", () => {
  expect(decisionOf({ selected: ["Approve"] })).toEqual(
    Option.some({ answer: "approve" }),
  );
  expect(
    decisionOf({ selected: ["Send back"], note: " Keep the name " }),
  ).toEqual(Option.some({ answer: "revise", note: "Keep the name" }));
  expect(decisionOf({ selected: ["Fix it here"] })).toEqual(
    Option.some({ answer: "revise", note: "Fix it in this pull request" }),
  );
  expect(decisionOf({ selected: ["Leave it"] })).toEqual(
    Option.some({ answer: "drop" }),
  );
  // Agreeing with a held fix that changed nothing posts its replies
  expect(decisionOf({ selected: ["Agree, change nothing"] })).toEqual(
    Option.some({ answer: "approve" }),
  );
  expect(decisionOf({ selected: [], other: "Do it differently" })).toEqual(
    Option.some({ answer: "revise", note: "Do it differently" }),
  );
  expect(decisionOf({ selected: [] })).toEqual(Option.none());
});

test("what came of an answer is said plainly", () => {
  expect(
    settledText(fix("ask", "bbbbbbb2"), {
      settled: "pushed",
      commit: "ddddddd4",
    }),
  ).toBe(
    "Pushed [ddddddd](https://github.com/me/app/commit/ddddddd4) to [me/app#7](https://github.com/me/app/pull/7).",
  );
  expect(
    settledText(fix("ask", "bbbbbbb2"), {
      settled: "failed",
      note: "me/app#7 merged first",
    }),
  ).toBe("Couldn't push it: me/app#7 merged first. Nothing was pushed.");
});
