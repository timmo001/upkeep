/**
 * The outcome block as properties: for each contract, generated valid
 * payloads wrapped in generated prose parse to the outcome the contract
 * gives; no block, two blocks, broken JSON, a missing field, a verdict that
 * disagrees with its findings and `needs-you` without a question are issues;
 * and text with no block never parses.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Output, type OutputContract } from "@upkeep/api/steps";
import { expect } from "bun:test";
import { Result, Schema } from "effect";
import { parseOutput, readOutput } from "./Output.ts";

const letters = gen.stringOf(
  gen.constantFrom("a", "b", "c", "d", "e", "-", ":"),
  {
    minLength: 1,
    maxLength: 12,
  },
);

const prose = gen.stringOf(
  gen.constantFrom("a", "b", " ", "\n", ".", "1", "{", "}", "`", "#"),
  { maxLength: 60 },
);

const finding = gen.record({ key: letters, summary: letters });

const choice = gen.record({ id: letters, label: letters });

const question = gen.record({
  title: letters,
  summary: gen.string({ maxLength: 20 }),
  choices: gen.array(choice, { maxLength: 3 }),
  recommendation: letters,
});

type Payload = Readonly<Record<string, typeof Schema.Json.Type>>;

type Valid = {
  readonly contract: OutputContract;
  readonly payload: Payload;
  readonly outcome: "nothing" | "done" | "held";
  /** How many findings the outcome should carry. */
  readonly items: number;
};

const wiki = gen.record({
  path: gen.constantFrom("repos/a/b", "sources/c"),
  kind: gen.constantFrom("fix", "decision", "new-page"),
  text: letters,
  why: letters,
});

const valid = gen.oneOf<Valid>([
  gen
    .tuple(
      letters,
      gen.array(finding, { maxLength: 4 }),
      gen.option(question, { nil: undefined }),
    )
    .map(([summary, findings, asked]): Valid => ({
      contract: "findings",
      payload:
        asked === undefined
          ? { summary, findings }
          : { summary, findings, question: asked },
      outcome:
        asked !== undefined
          ? "held"
          : findings.length === 0
            ? "nothing"
            : "done",
      items: findings.length,
    })),
  gen
    .tuple(
      letters,
      gen.constantFrom("changed", "nothing"),
      gen.option(question, { nil: undefined }),
    )
    .map(([summary, result, asked]): Valid => ({
      contract: "change",
      payload:
        asked === undefined
          ? { summary, result }
          : { summary, result, question: asked },
      outcome:
        asked !== undefined
          ? "held"
          : result === "nothing"
            ? "nothing"
            : "done",
      items: 0,
    })),
  gen
    .tuple(
      letters,
      gen.array(finding, { minLength: 1, maxLength: 3 }),
      gen.bool(),
    )
    .map(([summary, findings, passes]): Valid => ({
      contract: "review",
      payload: passes
        ? { summary, verdict: "pass", findings: [] }
        : { summary, verdict: "changes", findings },
      outcome: "done",
      items: passes ? 0 : findings.length,
    })),
  gen.record({ title: letters, markdown: letters }).map((payload): Valid => ({
    contract: "report",
    payload,
    outcome: "done",
    items: 0,
  })),
  gen
    .record({ summary: letters, proposals: gen.array(wiki, { maxLength: 3 }) })
    .map((payload): Valid => ({
      contract: "wiki-proposals",
      payload,
      outcome: payload.proposals.length === 0 ? "nothing" : "done",
      items: payload.proposals.length,
    })),
  gen.record({ answer: letters }).map((payload): Valid => ({
    contract: "answer",
    payload,
    outcome: "done",
    items: 0,
  })),
]);

const wrap = (before: string, body: string, after: string) =>
  `${before}\n\`\`\`outcome\n${body}\n\`\`\`\n${after}`;

propTest(
  "a valid block inside prose parses to the outcome its contract gives",
  { maxRuns: 200 },
  property(valid, prose, prose, (each, before, after) => {
    const result = parseOutput({
      contract: each.contract,
      text: wrap(before, JSON.stringify(each.payload), after),
    });

    expect(Result.isSuccess(result)).toBe(true);

    if (Result.isFailure(result)) return;

    expect(result.success.outcome).toBe(each.outcome);
    expect(result.success.agent).toBe(true);
    expect(result.success.findings.length).toBe(each.items);

    if (each.contract === "report") {
      expect(result.success.outputs.length).toBe(1);
      expect(result.success.outputs.every(Output.guards.Report)).toBe(true);
    }
  }),
);

propTest(
  "no block, or two, is an issue naming the contract",
  property(valid, prose, gen.bool(), (each, text, twice) => {
    const body = JSON.stringify(each.payload);

    const result = parseOutput({
      contract: each.contract,
      text: twice ? wrap(text, body, wrap("", body, "")) : text,
    });

    expect(Result.isFailure(result)).toBe(true);

    if (Result.isFailure(result))
      expect(result.failure.contract).toBe(each.contract);
  }),
);

propTest(
  "a block that isn't JSON is an issue",
  property(valid, gen.string({ maxLength: 30 }), (each, noise) => {
    const result = parseOutput({
      contract: each.contract,
      text: wrap("", `not json ${noise.replaceAll("```", "")}`, ""),
    });

    expect(Result.isFailure(result)).toBe(true);
  }),
);

propTest(
  "a payload missing a required field is an issue",
  property(valid, (each) => {
    const keys = Object.keys(each.payload).filter((key) => key !== "question");
    const [dropped] = keys;

    if (dropped === undefined) return;

    // `findings` on a pass review and `findings`/`proposals` in an empty list are still required
    const { [dropped]: _gone, ...rest } = each.payload;

    const result = parseOutput({
      contract: each.contract,
      text: wrap("", JSON.stringify(rest), ""),
    });

    expect(Result.isFailure(result)).toBe(true);
  }),
);

propTest(
  "a verdict that disagrees with its findings is an issue",
  property(
    letters,
    gen.array(finding, { minLength: 1, maxLength: 3 }),
    (summary, findings) => {
      const passWithFindings = parseOutput({
        contract: "review",
        text: wrap(
          "",
          JSON.stringify({ summary, verdict: "pass", findings }),
          "",
        ),
      });

      const changesWithNone = parseOutput({
        contract: "review",
        text: wrap(
          "",
          JSON.stringify({ summary, verdict: "changes", findings: [] }),
          "",
        ),
      });

      expect(Result.isFailure(passWithFindings)).toBe(true);
      expect(Result.isFailure(changesWithNone)).toBe(true);
    },
  ),
);

propTest(
  "needs-you without a question is an issue, and with one is held",
  property(letters, question, (summary, asked) => {
    const without = parseOutput({
      contract: "change",
      text: wrap("", JSON.stringify({ summary, result: "needs-you" }), ""),
    });

    const withIt = readOutput({
      contract: "change",
      text: wrap(
        "",
        JSON.stringify({ summary, result: "needs-you", question: asked }),
        "",
      ),
    });

    expect(Result.isFailure(without)).toBe(true);
    expect(Result.isSuccess(withIt) && withIt.success.outcome.outcome).toBe(
      "held",
    );
    expect(Result.isSuccess(withIt) && withIt.success.question?.title).toBe(
      asked.title,
    );
  }),
);

propTest(
  "text with no outcome block never parses",
  property(
    gen.constantFrom<OutputContract>(
      "findings",
      "change",
      "review",
      "report",
      "wiki-proposals",
      "answer",
    ),
    prose,
    (contract, text) => {
      expect(Result.isFailure(parseOutput({ contract, text }))).toBe(true);
    },
  ),
);

propTest(
  "a block that is never closed is an issue",
  property(valid, prose, (each, before) => {
    const result = parseOutput({
      contract: each.contract,
      text: `${before}\n\`\`\`outcome\n${JSON.stringify(each.payload)}`,
    });

    expect(Result.isFailure(result)).toBe(true);
  }),
);
