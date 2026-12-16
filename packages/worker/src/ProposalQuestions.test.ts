/** How a proposal is asked in the Inbox, and how your answer to it is taken. */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { Domain } from "@upkeep/api";
import { expect } from "bun:test";
import { Option } from "effect";
import {
  answerOf,
  choices,
  outcomeText,
  questionBody,
} from "./ProposalQuestions";

const notes = ["", "   ", "Not before the release", " why\n"] as const;

const states = [
  "waiting",
  "building",
  "applying",
  "landed",
  "approved",
  "later",
  "dropped",
  "stale",
] as const satisfies ReadonlyArray<Domain.ProposalState>;

const modes = [
  "held",
  "always-held",
  "write-up",
  "push",
] as const satisfies ReadonlyArray<Domain.ProposalMode>;

const proposal = (
  state: Domain.ProposalState,
  mode: Domain.ProposalMode,
): Domain.Proposal => ({
  id: "01P",
  repo: "timmo001/groundwork",
  source: "WCAG 2.2",
  title: "Larger targets",
  why: "WCAG 2.2 added a minimum target size",
  how: "Raise the buttons' minimum size",
  tradeOffs: null,
  patch: null,
  base: null,
  mode,
  state,
  until: state === "later" ? 1_800_000_000_000 : null,
  note: null,
  commit: state === "landed" ? "abcdef0123456789" : null,
  session: null,
  asked: null,
  thread: null,
  at: 1,
});

const expected = {
  "Start in Upkeep": "approve",
  "Start locally": "local",
  "Not now": "later",
  Drop: "drop",
} as const;

propTest(
  "a choice is taken as its answer with your note, and a note alone asks for a rewrite",
  property(
    gen.constantFrom<string | null>(...choices, "Something else", null),
    gen.constantFrom(...notes),
    gen.constantFrom(...notes),
    (selected, note, other) => {
      const answer = answerOf({
        selected: selected === null ? null : [selected],
        note,
        other,
      });

      const written = [note.trim(), other.trim()]
        .filter((text) => text !== "")
        .join("\n\n");

      const choice = choices.find((each) => each === selected);

      if (choice !== undefined) {
        expect(Option.getOrNull(answer)).toEqual({
          answer: expected[choice],
          note: written === "" ? null : written,
        });

        return;
      }

      // Nothing chosen asks nothing, unless you wrote something
      expect(Option.getOrNull(answer)).toEqual(
        written === "" ? null : { answer: "revise", note: written },
      );
    },
  ),
);

propTest(
  "what came of an answer is said for every state but one still waiting on you",
  property(
    gen.constantFrom(...states),
    gen.constantFrom(...modes),
    gen.constantFrom(true, false),
    (state, mode, revising) => {
      const text = outcomeText(proposal(state, mode), revising);

      if (state === "waiting") expect(text === null).toBe(!revising);
      else expect(text).not.toBeNull();
    },
  ),
);

propTest(
  "a proposal's message asks one question offering every choice, recommending one of them",
  property(
    gen.constantFrom(...modes),
    gen.constantFrom<string | null>("https://upkeep.test/proposals", null),
    (mode, page) => {
      const body = questionBody(proposal("waiting", mode), page);

      expect(body.match(/^:::question$/gm)).toHaveLength(1);

      for (const choice of choices) expect(body).toContain(`- [ ] ${choice}`);

      expect(body).toContain(
        `Recommended: ${mode === "write-up" ? "Start locally" : "Start in Upkeep"}`,
      );
      expect(body.includes("Open it in Upkeep")).toBe(page !== null);
    },
  ),
);
