/**
 * Reading an agent's last message against its output contract, a pure module.
 * The message must hold exactly one fenced block whose info string is
 * `outcome`, with JSON in it; anything else is an issue, and a step that
 * gets one fails rather than guess. `parseOutput` is the declared
 * `ParseOutput`; `readOutput` also gives what AgentRun acts on beyond the
 * outcome (the question, the proposals). `guide` is what the prompt tells the
 * agent about each contract.
 */
import type { OutputIssue, ParseOutput } from "@upkeep/api/outputs";
import { Choice } from "@upkeep/api/held/Schema";
import { WikiPath } from "@upkeep/api/ids";
import {
  Finding,
  Output,
  type OutputContract,
  type StepOutcome,
} from "@upkeep/api/steps";
import { ProposalKind } from "@upkeep/api/wiki/Schema";
import { Result, Schema } from "effect";

export const Question = Schema.Struct({
  title: Schema.NonEmptyString,
  summary: Schema.String,
  choices: Schema.Array(Choice),
  /** Every decision comes with one. */
  recommendation: Schema.NonEmptyString,
});

export interface Question extends Schema.Schema.Type<typeof Question> {}

export const ProposalBlock = Schema.Struct({
  path: WikiPath,
  kind: ProposalKind,
  text: Schema.String,
  heading: Schema.optionalKey(Schema.String),
  why: Schema.String,
  urgent: Schema.optionalKey(Schema.Boolean),
});

export interface ProposalBlock extends Schema.Schema.Type<
  typeof ProposalBlock
> {}

const blocks = {
  findings: Schema.Struct({
    summary: Schema.NonEmptyString,
    findings: Schema.Array(Finding),
    question: Schema.optionalKey(Question),
  }),
  change: Schema.Struct({
    summary: Schema.NonEmptyString,
    result: Schema.Literals(["changed", "nothing", "needs-you"]),
    question: Schema.optionalKey(Question),
    noticeable: Schema.optionalKey(Schema.String),
  }),
  review: Schema.Struct({
    summary: Schema.NonEmptyString,
    verdict: Schema.Literals(["pass", "changes"]),
    findings: Schema.Array(Finding),
    question: Schema.optionalKey(Question),
  }),
  report: Schema.Struct({
    title: Schema.NonEmptyString,
    markdown: Schema.NonEmptyString,
  }),
  "wiki-proposals": Schema.Struct({
    summary: Schema.NonEmptyString,
    proposals: Schema.Array(ProposalBlock),
  }),
  answer: Schema.Struct({ answer: Schema.NonEmptyString }),
} as const satisfies Record<OutputContract, Schema.Constraint>;

export interface Parsed {
  readonly outcome: StepOutcome;
  readonly question?: Question;
  /** A change people will notice: what's different for them, in one line. */
  readonly noticeable?: string;
  readonly proposals?: ReadonlyArray<ProposalBlock>;
}

const issue = (contract: OutputContract, message: string): OutputIssue => ({
  contract,
  message,
});

const oneLine = (text: string) =>
  text.replaceAll(/\s+/g, " ").trim().slice(0, 300);

/** The bodies of the `outcome` blocks in a message, and whether one never closed. */
const outcomeBlocks = (text: string) => {
  const found: Array<string> = [];
  let open: Array<string> | undefined;

  for (const line of text.split(/\r?\n/)) {
    if (open === undefined) {
      if (/^\s*```outcome\s*$/.test(line)) open = [];
    } else if (/^\s*```\s*$/.test(line)) {
      found.push(open.join("\n"));
      open = undefined;
    } else open.push(line);
  }

  return { found, unclosed: open !== undefined };
};

/** A title as a lower-case, dash-joined name. */
export const slug = (title: string) =>
  title
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 60);

const asOutcome = (
  summary: string,
  outcome: StepOutcome["outcome"],
  rest: Partial<Pick<StepOutcome, "findings" | "outputs">> = {},
): StepOutcome => ({
  outcome,
  summary,
  findings: rest.findings ?? [],
  outputs: rest.outputs ?? [],
  agent: true,
});

type JsonValue = typeof Schema.Json.Type;

const decodeWith = <
  S extends Schema.Constraint & Schema.ConstraintDecoder<unknown>,
>(
  contract: OutputContract,
  schema: S,
  value: JsonValue,
) =>
  Result.mapError(Schema.decodeUnknownResult(schema)(value), (error) =>
    issue(contract, oneLine(error.message)),
  );

const parsedOf = (
  contract: OutputContract,
  value: JsonValue,
): Result.Result<Parsed, OutputIssue> => {
  switch (contract) {
    case "findings":
      return Result.map(
        decodeWith(contract, blocks.findings, value),
        (block) => ({
          outcome: asOutcome(
            block.summary,
            block.question !== undefined
              ? "held"
              : block.findings.length === 0
                ? "nothing"
                : "done",
            { findings: block.findings },
          ),
          ...(block.question !== undefined && { question: block.question }),
        }),
      );

    case "change":
      return Result.flatMap(
        decodeWith(contract, blocks.change, value),
        (block) =>
          block.result === "needs-you" && block.question === undefined
            ? Result.fail(
                issue(contract, "result is needs-you but there is no question"),
              )
            : Result.succeed({
                outcome: asOutcome(
                  block.summary,
                  block.question !== undefined
                    ? "held"
                    : block.result === "nothing"
                      ? "nothing"
                      : "done",
                ),
                ...(block.question !== undefined && {
                  question: block.question,
                }),
                ...(block.noticeable !== undefined &&
                  block.noticeable.trim() !== "" && {
                    noticeable: block.noticeable.trim(),
                  }),
              }),
      );

    case "review":
      return Result.flatMap(
        decodeWith(contract, blocks.review, value),
        (block) => {
          if (block.verdict === "pass" && block.findings.length > 0)
            return Result.fail(
              issue(contract, "verdict is pass but there are findings"),
            );

          if (block.verdict === "changes" && block.findings.length === 0)
            return Result.fail(
              issue(contract, "verdict is changes but there are no findings"),
            );

          return Result.succeed({
            outcome: asOutcome(
              block.summary,
              block.question !== undefined ? "held" : "done",
              { findings: block.findings },
            ),
            ...(block.question !== undefined && { question: block.question }),
          });
        },
      );

    case "report":
      return Result.map(
        decodeWith(contract, blocks.report, value),
        (block) => ({
          outcome: asOutcome(block.title, "done", {
            outputs: [
              Output.cases.Report.make({
                id: slug(block.title) || "report",
                title: block.title,
                markdown: block.markdown,
              }),
            ],
          }),
        }),
      );

    case "wiki-proposals":
      return Result.map(
        decodeWith(contract, blocks["wiki-proposals"], value),
        (block) => ({
          outcome: asOutcome(
            block.summary,
            block.proposals.length === 0 ? "nothing" : "done",
            {
              findings: block.proposals.map((proposal): Finding => ({
                key: `wiki:${proposal.path}#${proposal.heading ?? ""}`,
                summary: `${proposal.kind} ${proposal.path}${proposal.heading === undefined ? "" : `#${proposal.heading}`}: ${proposal.why}`,
                data: Schema.encodeSync(ProposalBlock)(proposal),
              })),
            },
          ),
          proposals: block.proposals,
        }),
      );

    case "answer":
      return Result.map(
        decodeWith(contract, blocks.answer, value),
        (block) => ({
          outcome: asOutcome(block.answer, "done"),
        }),
      );
  }
};

const decodeJson = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Json),
);

export const readOutput = (input: {
  readonly contract: OutputContract;
  readonly text: string;
}): Result.Result<Parsed, OutputIssue> => {
  const { contract } = input;
  const { found, unclosed } = outcomeBlocks(input.text);

  if (unclosed)
    return Result.fail(issue(contract, "the outcome block is never closed"));

  const [only, ...extra] = found;

  if (only === undefined)
    return Result.fail(issue(contract, "no outcome block"));

  if (extra.length > 0)
    return Result.fail(
      issue(contract, `${found.length} outcome blocks, wanted exactly one`),
    );

  const json = decodeJson(only);

  if (Result.isFailure(json))
    return Result.fail(issue(contract, "the outcome block isn't valid JSON"));

  return parsedOf(contract, json.success);
};

/** The declared `ParseOutput`: the outcome the contract asks for, or what's wrong. */
export const parseOutput: ParseOutput = (input) =>
  Result.map(readOutput(input), (parsed) => parsed.outcome);

const questionText = `Only when you can't go on without the user's decision, add "question": { "title": "...", "summary": "...", "choices": [{ "id": "...", "label": "..." }], "recommendation": "<the id of the choice you recommend>" }. Every question comes with a recommendation.`;

/** What the prompt tells the agent about a contract: its instructions and an example block. */
export const guide: Readonly<
  Record<
    OutputContract,
    { readonly instructions: string; readonly example: string }
  >
> = {
  findings: {
    instructions: `End your last message with exactly one fenced block whose info string is outcome, holding JSON: { "summary": "...", "findings": [{ "key": "<stable id>", "summary": "...", "repo": "owner/name", "data": {} }] }. "repo" and "data" are optional. No findings means nothing was found. ${questionText}`,
    example:
      '```outcome\n{ "summary": "Found one stale branch", "findings": [{ "key": "stale:feat", "summary": "feat is 30 commits behind" }] }\n```',
  },
  change: {
    instructions: `Commit what you change in the checkout, but never push: Upkeep pushes. End your last message with exactly one fenced block whose info string is outcome, holding JSON: { "summary": "...", "result": "changed" | "nothing" | "needs-you" }. Use "needs-you" only with a question. Add "noticeable" only when the change alters how something people use looks or works: one plain line saying what's different for them. A refactor, a dependency update, a test or a CI fix isn't one. ${questionText}`,
    example:
      '```outcome\n{ "summary": "Fixed the failing lint rule", "result": "changed" }\n```',
  },
  review: {
    instructions: `Review the change and edit nothing. End your last message with exactly one fenced block whose info string is outcome, holding JSON: { "summary": "...", "verdict": "pass" | "changes", "findings": [{ "key": "<stable id>", "summary": "<the point>" }] }. "pass" has no findings; "changes" has at least one. ${questionText}`,
    example:
      '```outcome\n{ "summary": "One point to fix", "verdict": "changes", "findings": [{ "key": "point-1", "summary": "The loop never ends when the list is empty" }] }\n```',
  },
  report: {
    instructions:
      'End your last message with exactly one fenced block whose info string is outcome, holding JSON: { "title": "...", "markdown": "<the whole report>" }.',
    example:
      '```outcome\n{ "title": "Weekly summary", "markdown": "# Weekly summary\\n\\nNothing broke." }\n```',
  },
  "wiki-proposals": {
    instructions:
      'End your last message with exactly one fenced block whose info string is outcome, holding JSON: { "summary": "...", "proposals": [{ "path": "<wiki path>", "kind": "fix" | "decision" | "new-page", "text": "<the entry as it should read now>", "heading": "...", "why": "...", "urgent": false }] }. "heading" names the ### entry the text writes, and the text leaves that heading line out. A "decision" needs one, and so does a "fix" unless its text is the whole page below its title: a fix with no "heading" replaces all of that. A "new-page" needs none. "urgent" is optional. No proposals means nothing to change.',
    example:
      '```outcome\n{ "summary": "One entry is out of date", "proposals": [{ "path": "repos/acme/widgets", "kind": "fix", "text": "Widgets builds with Bun 1.4.", "heading": "Build", "why": "The lockfile says so" }] }\n```',
  },
  answer: {
    instructions:
      'End your last message with exactly one fenced block whose info string is outcome, holding JSON: { "answer": "<your answer>" }.',
    example: '```outcome\n{ "answer": "Yes, it is safe to merge." }\n```',
  },
};
