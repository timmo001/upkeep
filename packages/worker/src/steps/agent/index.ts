/**
 * The `agent` step: an agent session for what the step before found. `check`
 * passes on the previous step's findings, so no findings means no session.
 * `act` groups them by repository and branch (and by kind when the step names
 * a prompt per kind) and runs one agent per group, one after another, each in
 * a checkout of its branch or, with no repository, an empty scratch folder.
 */
import type { RepoSlug } from "@upkeep/api/ids";
import {
  defineStep,
  type Finding,
  type StepContext,
  type StepFailed,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Effect, Option, Schema } from "effect";
import { AgentRun } from "../../agents/run/AgentRun.ts";
import { CurrentRun } from "../../runtime/Steps.ts";

export const check = Effect.fn("agent.check")(function* (
  _input: StepInput<"agent">,
  _context: StepContext,
) {
  const current = yield* CurrentRun;

  return current.previous;
});

const Hints = Schema.Struct({
  /** The branch the finding belongs on. */
  ref: Schema.optionalKey(Schema.NonEmptyString),
  /** The fix is a rebase, so its push is forced over the tip read. */
  rewrite: Schema.optionalKey(Schema.Boolean),
});

const decodeHints = Schema.decodeUnknownOption(Hints);

const hintsOf = (finding: Finding) =>
  Option.getOrElse(decodeHints(finding.data), (): typeof Hints.Type => ({}));

/** The branch a finding belongs on, when it says. */
export const refOf = (finding: Finding): string | undefined =>
  hintsOf(finding).ref;

export const rewrites = (finding: Finding) => hintsOf(finding).rewrite === true;

export interface Group {
  readonly repo?: RepoSlug;
  readonly ref?: string;
  readonly kind?: string;
  readonly findings: ReadonlyArray<Finding>;
}

/** Findings by repository, branch and, when `splitKinds`, kind, in the order they first appear. */
export const groupFindings = (
  findings: ReadonlyArray<Finding>,
  repo: RepoSlug | undefined,
  splitKinds: boolean,
): ReadonlyArray<Group> => {
  const groups = new Map<
    string,
    { head: Omit<Group, "findings">; findings: Array<Finding> }
  >();

  for (const finding of findings) {
    const where = repo ?? finding.repo;
    const ref = refOf(finding);
    const kind = splitKinds ? finding.kind : undefined;
    const key = JSON.stringify([where ?? null, ref ?? null, kind ?? null]);
    const found = groups.get(key);

    if (found === undefined)
      groups.set(key, {
        head: {
          ...(where !== undefined && { repo: where }),
          ...(ref !== undefined && { ref }),
          ...(kind !== undefined && { kind }),
        },
        findings: [finding],
      });
    else found.findings.push(finding);
  }

  return [...groups.values()].map((each) => ({
    ...each.head,
    findings: each.findings,
  }));
};

const rank = { failed: 3, held: 2, done: 1, nothing: 0 } as const;

/** Failed if any failed, else held if any held, else done if any done, else nothing. */
export const join = (
  outcomes: ReadonlyArray<StepOutcome>,
): StepOutcome["outcome"] =>
  outcomes.reduce<StepOutcome["outcome"]>(
    (best, each) => (rank[each.outcome] > rank[best] ? each.outcome : best),
    "nothing",
  );

export const act = Effect.fn("agent.act")(function* (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"agent">,
  context: StepContext,
) {
  const current = yield* CurrentRun;
  const agentRun = yield* AgentRun;
  const automation = current.run.definition.title;

  const groups = groupFindings(
    findings,
    input.repo,
    input.prompts !== undefined,
  );

  const outcomes: Array<StepOutcome> = [];

  for (const group of groups) {
    const label = group.repo ?? group.findings[0]?.summary ?? automation;

    const outcome = yield* Effect.scoped(
      agentRun.run({
        key: `${context.run}:${current.index}:${group.repo ?? ""}@${group.ref ?? ""}${group.kind === undefined ? "" : `:${group.kind}`}`,
        role: input.role,
        prompt:
          (group.kind === undefined
            ? undefined
            : input.prompts?.[group.kind]) ?? input.prompt,
        output: input.output,
        title: `${automation}: ${label}`,
        why: `${automation}, step ${current.index + 1}`,
        ...(group.repo !== undefined && { repo: group.repo }),
        findings: group.findings,
        workspace: group.repo === undefined ? "scratch" : "checkout",
        ...(group.ref !== undefined && { ref: group.ref }),
        edits: input.output === "change",
        ...(input.timeBox !== undefined && { minutes: input.timeBox }),
        force: group.findings.some(rewrites),
      }),
    ).pipe(
      Effect.map((result) => result.outcome),
      Effect.catchIf(
        (error: StepFailed) => !error.transient,
        (error) =>
          Effect.succeed({
            outcome: "failed",
            summary: error.message,
            findings: group.findings,
            outputs: [],
            agent: true,
          } satisfies StepOutcome),
      ),
    );

    outcomes.push(outcome);
  }

  return {
    outcome: join(outcomes),
    summary: outcomes
      .flatMap((each) => (each.summary === "" ? [] : [each.summary]))
      .join("; "),
    findings: outcomes.flatMap((each) => each.findings),
    outputs: outcomes.flatMap((each) => each.outputs),
    agent: outcomes.length > 0,
  } satisfies StepOutcome;
});

export const step = defineStep<"agent", AgentRun | CurrentRun>({
  id: "agent",
  check,
  act,
});
