/**
 * The `review` step, Bugbot's replacement: a reviewer agent reads a change
 * and says what's wrong with it. `check` resolves the target to a base and a
 * head through GitHub, and finds nothing for an empty range, so no agent
 * starts. `act` reviews it in a checkout at the head, with no edits, and
 * returns the points as a report; unless held, it also wakes the
 * coordinator's session with them. Nothing is posted to GitHub.
 */
import { GitHub, Api, type GitHubError } from "@timmo001/effect-gh";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { RepoSlug } from "@upkeep/api/ids";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import {
  defineStep,
  type Finding,
  Output,
  StepFailed,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Effect, Option, Schema } from "effect";
import { AgentRun } from "../../agents/run/AgentRun.ts";
import { GitHubAccess, githubFailure } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";

type Target = NonNullable<StepInput<"review">["target"]>;

const failure = (error: GitHubError) => githubFailure("review", error);

const failed = (message: string) =>
  new StepFailed({ step: "review", message, transient: false });

const fullSha = /^[0-9a-f]{40}$/i;

const Compare = Schema.Struct({
  total_commits: Schema.Int,
  merge_base_commit: Schema.Struct({ sha: Schema.String }),
});

/** A branch's repository is null once a fork is deleted. */
const Side = Schema.Struct({
  sha: Schema.String,
  repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
});

const Pull = Schema.Struct({ base: Side, head: Side });

const Commit = Schema.Struct({ sha: Schema.String });

const Repository = Schema.Struct({ default_branch: Schema.String });

/** What `check` found, in a finding's `data`, for `act` to read. */
const Range = Schema.Struct({
  repo: RepoSlug,
  /** The commit the range starts from. */
  base: Schema.String,
  /** Where the checkout is made: a branch, a pull request's head or a SHA. */
  ref: Schema.String,
  label: Schema.String,
  /** The head isn't known to be the repository's own code. */
  foreign: Schema.Boolean,
});

type Range = typeof Range.Type;

const decodeRange = Schema.decodeUnknownOption(Range);

const label = (target: Target) =>
  "pr" in target
    ? `pull request ${target.pr}`
    : "branch" in target
      ? `branch ${target.branch}`
      : `${target.from}..${target.to}`;

export const check = Effect.fn("review.check")(function* (
  input: StepInput<"review">,
  _context: StepContext,
) {
  const access = yield* GitHubAccess;
  const runLog = yield* RunLog;
  const client = yield* access.client({ repo: input.repo, use: "read" });

  const read = <A>(effect: Effect.Effect<A, GitHubError, GitHub>) =>
    effect.pipe(
      Effect.provideService(GitHub, client),
      Effect.mapError(failure),
    );

  const { target, repo } = input;

  const ends = yield* Effect.gen(function* () {
    if ("pr" in target) {
      const pull = yield* read(
        Api.json(
          { endpoint: `repos/${repo}/pulls/${target.pr}`, method: "GET" },
          Pull,
        ),
      );

      return {
        base: pull.base.sha,
        head: pull.head.sha,
        ref: `refs/pull/${target.pr}/head`,
        foreign:
          pull.head.repo === null ||
          pull.base.repo === null ||
          pull.head.repo.full_name !== pull.base.repo.full_name,
      };
    }

    if ("branch" in target) {
      const found = yield* read(
        Api.json({ endpoint: `repos/${repo}`, method: "GET" }, Repository),
      );

      return {
        base: found.default_branch,
        head: target.branch,
        ref: target.branch,
        foreign: false,
      };
    }

    const to = fullSha.test(target.to)
      ? target.to
      : (yield* read(
          Api.json(
            {
              endpoint: `repos/${repo}/commits/${encodeURIComponent(target.to)}`,
              method: "GET",
            },
            Commit,
          ),
        )).sha;

    // A bare commit can be one a fork's pull request brought
    return { base: target.from, head: target.to, ref: to, foreign: true };
  });

  const compared = yield* read(
    Api.json(
      {
        endpoint: `repos/${repo}/compare/${encodeURIComponent(ends.base)}...${encodeURIComponent(ends.head)}?per_page=1`,
        method: "GET",
      },
      Compare,
    ),
  );

  if (compared.total_commits === 0) {
    yield* runLog.info(`${label(target)} has no commits to review`);

    return [];
  }

  const range: Range = {
    repo,
    base: compared.merge_base_commit.sha,
    ref: ends.ref,
    label: label(target),
    foreign: ends.foreign,
  };

  return [
    {
      key: `review:${repo}:${ends.base}...${ends.head}`,
      kind: "review",
      summary: `${compared.total_commits} commits to review on ${label(target)}`,
      repo,
      data: Schema.encodeSync(Range)(range),
    },
  ] satisfies ReadonlyArray<Finding>;
});

const list = (points: ReadonlyArray<Finding>) =>
  points.length === 0
    ? "No points."
    : points.map((point) => `- ${point.summary}`).join("\n");

export const act = Effect.fn("review.act")(function* (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"review">,
  context: StepContext,
) {
  const current = yield* CurrentRun;
  const agentRun = yield* AgentRun;
  const sessions = yield* Sessions;
  const coordinators = yield* Coordinators;
  const runLog = yield* RunLog;

  const range = findings.flatMap((finding) => {
    const decoded = decodeRange(finding.data);

    return Option.isSome(decoded) ? [decoded.value] : [];
  })[0];

  if (range === undefined)
    return yield* failed("The review check left no range");

  const title = `Review of ${range.label}`;

  const result = yield* Effect.scoped(
    agentRun.run({
      key: `${context.run}:${current.index}:${range.repo}@${range.ref}`,
      role: "reviewer",
      prompt: [
        `Review the change on ${range.label} of ${range.repo}: the commits from ${range.base} to HEAD in this checkout (see git log ${range.base}..HEAD and git diff ${range.base}...HEAD).`,
        "Look for defects, unmet requirements and breaks in the repository's own conventions. Raise only points that matter, and edit nothing.",
      ].join("\n\n"),
      output: "review",
      title,
      why: `${title}, step ${current.index + 1}`,
      repo: range.repo,
      findings: [],
      workspace: "checkout",
      ref: range.ref,
      foreign: range.foreign,
      edits: false,
      ...(input.timeBox !== undefined && { minutes: input.timeBox }),
    }),
  );

  const points = result.outcome.findings;

  const report = Output.cases.Report.make({
    id: `review:${range.repo}:${range.ref}:${range.base}`,
    title,
    markdown: `# ${title}\n\n${result.outcome.summary}\n\n${list(points)}\n`,
  });

  if (points.length > 0 && !context.hold) {
    const coordinator = yield* coordinators
      .get({ coordinator: context.coordinator })
      .pipe(Effect.option);

    const session = Option.isSome(coordinator)
      ? coordinator.value.session
      : undefined;

    if (session === undefined)
      yield* runLog.warn(
        "The coordinator has no session to wake with the points",
      );
    else
      yield* sessions
        .wake({
          session,
          reason: "review-findings",
          message: `${title}\n\n${list(points)}`,
        })
        .pipe(
          Effect.tap(() =>
            runLog.info(`Woke the coordinator with ${points.length} points`),
          ),
          Effect.catch((error) =>
            runLog.warn(`Couldn't wake the coordinator: ${String(error)}`),
          ),
        );
  }

  return {
    outcome: result.outcome.outcome === "held" ? "held" : "done",
    summary: result.outcome.summary,
    findings: points,
    outputs: [report, ...result.outcome.outputs],
    agent: true,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "review",
  AgentRun | GitHubAccess | RunLog | Sessions | Coordinators | CurrentRun
>({ id: "review", check, act });
