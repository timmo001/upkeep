/**
 * The text of a pull request cut up for its card: nothing GitHub shows is lost,
 * and what it hides is left out of the drawing but never out of the source.
 */
import { sentBack } from "@upkeep/api/held/pull";
import type { Held } from "@upkeep/api/held/Schema";
import { RepoSlug } from "@upkeep/api/ids";
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { DateTime } from "effect";
import {
  alsoOf,
  blocksOf,
  callAnswers,
  endedLine,
  githubText,
  piecesOf,
  referencesOf,
  unpictured,
} from "./view.ts";

const lists = gen.constantFrom(undefined, [], ["one"], ["one", "two"]);

propTest(
  "an agent's own call names each list of labels and people it has anything in, and no empty one",
  property(lists, lists, lists, (labels, addAssignees, removeReviewers) => {
    const call = {
      ...(labels && { labels }),
      ...(addAssignees && { addAssignees }),
      ...(removeReviewers && { removeReviewers }),
    };

    expect(
      alsoOf(call).map(({ name, values }) => `${name}: ${values.join(", ")}`),
    ).toEqual(
      [
        ["Labels", labels],
        ["Adds assignees", addAssignees],
        ["Removes reviewers", removeReviewers],
      ].flatMap(([name, values]) =>
        Array.isArray(values) && values.length > 0
          ? [`${String(name)}: ${values.join(", ")}`]
          : [],
      ),
    );
  }),
);

propTest(
  "an agent's own call is allowed only by a sign-in that counts with no comment typed, sent back only by one that counts, and the button says which of the two it does",
  property(
    gen.int(0, 3),
    gen.constantFrom(true, false),
    (comments, approves) => {
      const answers = callAnswers(comments, approves);

      expect(answers.allowOff).toBe(!approves || comments > 0);
      expect(answers.backOff).toBe(!approves);
      expect(answers.back).toBe(
        comments === 0 ? "Deny" : `Send feedback (${comments})`,
      );
    },
  ),
);

propTest(
  "how an agent's own call ended says when and from which sign-in, and never that anything was opened or changed",
  property(
    gen.constantFrom("allow-once", "deny", undefined),
    gen.constantFrom("", "Use the other base"),
    gen.constantFrom("phone", undefined),
    (choice, text, device) => {
      const at = DateTime.makeUnsafe(0);

      const answer: Held["answer"] =
        choice === undefined
          ? undefined
          : {
              from: "dashboard",
              at,
              choice,
              ...(text && { text }),
              ...(device && { device }),
            };

      const line = endedLine(
        { ...(answer && { answer }), settledAt: at },
        () => "noon",
      );

      expect(line).toContain(" at noon");
      expect(line).not.toMatch(/open|chang/i);
      expect(line.includes(", from phone")).toBe(
        choice !== undefined && device !== undefined,
      );
      expect(line.startsWith("The agent stopped asking")).toBe(
        choice === undefined,
      );
      expect(line.startsWith("You allowed it")).toBe(choice === "allow-once");
      expect(line.startsWith("You sent it back")).toBe(
        choice === "deny" && sentBack(answer) !== undefined,
      );
    },
  ),
);

test("cuts the text into pieces at the user's boxes, list items and headings, keeping line numbers", () => {
  const body = [
    "## Checklist",
    "<!--",
    "  hidden",
    "-->",
    "- [x] Tested <!-- aside -->",
    "  - on [this][ref]",
    "- [ ] Understood",
    "",
    "[ref]: https://example.com",
    "```",
    "<!-- shown in code -->",
    "```",
  ].join("\n");

  expect(blocksOf(body, [{ line: 7, label: "Understood" }])).toEqual([
    { kind: "text", line: 1, text: "## Checklist", indent: 0 },
    { kind: "text", line: 5, text: "- [x] Tested ", indent: 0 },
    { kind: "text", line: 6, text: "- on [this][ref]", indent: 1 },
    { kind: "box", line: 7, label: "Understood" },
    {
      kind: "text",
      line: 10,
      text: "```\n<!-- shown in code -->\n```",
      indent: 0,
    },
  ]);
  expect(referencesOf(body)).toBe("[ref]: https://example.com");
});

test("draws a blank by name until its number is known, and leaves code alone", () => {
  const blank = {
    name: "docs",
    repo: RepoSlug.make("home-assistant/home-assistant.io"),
    headRepo: RepoSlug.make("octocat/home-assistant.io"),
    branch: "docs",
  };

  expect(
    githubText("See {{upkeep:docs}} and `#1`", "octocat/repo", [blank]),
  ).toBe("See `blank: docs, filled in once it's opened` and `#1`");

  expect(
    githubText("{{upkeep:docs}}, #2", "octocat/repo", [
      { ...blank, number: 7 },
    ]),
  ).toBe(
    "[home-assistant/home-assistant.io#7](https://github.com/home-assistant/home-assistant.io/pull/7), [#2](https://github.com/octocat/repo/pull/2)",
  );
});

test("draws no picture for a file the call attaches, with or without `./`", () => {
  expect(
    unpictured("![A](./before.png) ![B](shots/after.png) ![C](other.png)", [
      { path: "before.png", sha256: "", size: 1 },
      { path: "./shots/after.png", sha256: "", size: 1 },
    ]),
  ).toBe(
    "`file to attach: before.png` `file to attach: after.png` ![C](other.png)",
  );
});

test("shows characters that can't be seen, and blanks, as what they are", () => {
  expect(piecesOf("a\u202Eb {{upkeep:docs}}\r")).toEqual([
    { kind: "text", text: "a" },
    { kind: "unseen", code: "U+202E" },
    { kind: "text", text: "b " },
    { kind: "blank", name: "docs" },
  ]);
});
