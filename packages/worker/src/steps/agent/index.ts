/**
 * The `agent` step: an agent session for what the step before found. `check`
 * passes on the previous step's findings, so no findings means no session.
 * `act` groups them by repository and branch (and by kind when the step names
 * a prompt per kind) and runs one agent per group, one after another, each in
 * a checkout of its branch or, with no repository or one that's gone from
 * GitHub, an empty scratch folder.
 * A change for a group whose earlier review still waits starts no agent: one
 * still open, or answered and not yet settled by its `review-settle` run.
 */
import { AutomationId, HeldId, type RepoSlug } from "@upkeep/api/ids";
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Runs } from "@upkeep/api/runs/Service";
import {
  defineStep,
  type Finding,
  type StepContext,
  type StepFailed,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Effect, Option, Schema } from "effect";
import { AgentRun, type AgentRequest } from "../../agents/run/AgentRun.ts";
import { repositoryGone } from "../../agents/run/Workspace.ts";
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
  /** The branch a rebase puts the finding's branch on. */
  parent: Schema.optionalKey(Schema.NonEmptyString),
  /** The id of the report the agent writes, when the step before names it. */
  reportId: Schema.optionalKey(Schema.NonEmptyString),
  /** The subject of the standing Inbox thread the finding's items go to. */
  thread: Schema.optionalKey(Schema.NonEmptyString),
  /** Commands the agent's change must pass. */
  checks: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
});

const decodeHints = Schema.decodeUnknownOption(Hints);

/** What Runs puts in a `review-settle` firing's payload. */
const decodeSettling = Schema.decodeUnknownOption(
  Schema.Struct({ held: HeldId }),
);

const hintsOf = (finding: Finding) =>
  Option.getOrElse(decodeHints(finding.data), (): typeof Hints.Type => ({}));

/** The branch a finding belongs on, when it says. */
export const refOf = (finding: Finding): string | undefined =>
  hintsOf(finding).ref;

export const rewrites = (finding: Finding) => hintsOf(finding).rewrite === true;

/** The branch a group's rebase goes onto: its first rewriting finding that names one. */
export const ontoOf = (findings: ReadonlyArray<Finding>): string | undefined =>
  findings
    .filter(rewrites)
    .flatMap((finding) => hintsOf(finding).parent ?? [])[0];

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

/** What a group's held items are about, the same on every run of the automation: no run id in it. */
export const subjectOf = (
  automation: string,
  index: number,
  group: Group,
): string =>
  `agent:${automation}:${index}:${group.repo ?? ""}@${group.ref ?? ""}:${group.kind ?? ""}`;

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
  const held = yield* Held;
  const runs = yield* Runs;
  const automation = current.run.definition.title;

  /** The answered reviews whose settle run is still open. */
  const unsettled = Effect.gen(function* () {
    const settling = yield* runs.list({
      automation: AutomationId.make("review-settle"),
    });

    const items = yield* Effect.forEach(
      settling.flatMap((each) =>
        Option.toArray(decodeSettling(each.bindings.payload)),
      ),
      (each) => held.get({ held: each.held }).pipe(Effect.option),
    );

    return items.flatMap((item) =>
      Option.isSome(item) &&
      item.value.kind === "review" &&
      item.value.state === "answered"
        ? [item.value]
        : [],
    );
  });

  const groups = groupFindings(
    findings,
    input.repo,
    input.prompts !== undefined,
  );

  // A change waits for its review, so a repeat firing doesn't pile up another:
  // one still open, or one answered whose settle run hasn't ended, since what
  // is being landed isn't in its branch yet and would be built again
  const reviews =
    input.output === "change" && groups.length > 0
      ? [
          ...(yield* held.list({
            coordinator: context.coordinator,
            kinds: ["review"],
            states: ["open"],
            area: "all",
          })),
          ...(yield* unsettled),
        ]
      : [];

  const outcomes: Array<StepOutcome> = [];

  for (const group of groups) {
    const label = group.repo ?? group.findings[0]?.summary ?? automation;
    const subject = subjectOf(context.automation, current.index, group);

    const waiting = reviews.find(
      (each) =>
        each.about.subject === subject && each.about.repo === group.repo,
    );

    if (waiting !== undefined) {
      outcomes.push({
        outcome: "nothing",
        summary:
          waiting.state === "open"
            ? `Waiting on open review ${waiting.id}`
            : `Waiting on review ${waiting.id} to settle`,
        findings: [],
        outputs: [],
        agent: false,
      });

      continue;
    }

    const onto = ontoOf(group.findings);

    const reportId = group.findings.flatMap(
      (finding) => hintsOf(finding).reportId ?? [],
    )[0];

    const thread = group.findings.flatMap(
      (finding) => hintsOf(finding).thread ?? [],
    )[0];

    const checks = [
      ...new Set(
        group.findings.flatMap((finding) => hintsOf(finding).checks ?? []),
      ),
    ];

    const request: AgentRequest = {
      key: `${context.run}:${current.index}:${group.repo ?? ""}@${group.ref ?? ""}${group.kind === undefined ? "" : `:${group.kind}`}`,
      subject,
      role: input.role,
      prompt:
        (group.kind === undefined ? undefined : input.prompts?.[group.kind]) ??
        input.prompt,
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
      ...(onto !== undefined && { onto }),
      ...(reportId !== undefined && { reportId }),
      ...(thread !== undefined && { thread }),
      ...(checks.length > 0 && { checks }),
    };

    const outcome = yield* Effect.scoped(agentRun.run(request)).pipe(
      Effect.catchIf(
        (error: StepFailed) => error.message.startsWith(repositoryGone),
        () =>
          Effect.scoped(
            agentRun.run({
              ...request,
              // A later attempt tries the checkout again, so what this one
              // leaves to pick up is kept apart from it
              key: `${request.key}:gone`,
              prompt: `${request.prompt}\n\nThe repository ${group.repo} no longer exists on GitHub, so there's no checkout of it. Work from the findings alone.`,
              workspace: "scratch",
              edits: false,
              // A change needs a checkout, so all that's left is to report
              output: request.output === "change" ? "findings" : request.output,
            }),
          ),
      ),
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
    agent: outcomes.some((each) => each.agent),
  } satisfies StepOutcome;
});

export const step = defineStep<"agent", AgentRun | CurrentRun | Held | Runs>({
  id: "agent",
  check,
  act,
});
