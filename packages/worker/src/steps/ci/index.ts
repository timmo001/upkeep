/**
 * The `ci` step: what a finished workflow run on the default branch means.
 * `check` reads the runs on the commit the event named and decides (`red.ts`):
 * nothing for another branch, a commit that isn't the head any more, a
 * workflow rerun after the event or while nothing has failed yet, a transient
 * failure when it only ran out of GitHub's rate limit, a green finding when a
 * failure was open, and a red finding per failed workflow with the tail of its
 * log, whatever else still runs. `act` clears what went green, or wakes
 * whoever made the commit (`wake.ts`), or else, for a run's or a bot's commit
 * or with nobody to tell, joins the commit's open investigation
 * (`investigation.ts`) or runs the repository's checks at the commit so the
 * agent after it can tell a real failure from one only CI sees. A red commit
 * is recorded as an open failure either way.
 */
import { GitHub, Api, type GitHubError } from "@timmo001/effect-gh";
import type { Service as Checks } from "@upkeep/api/checks/Service";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import type { RepoSlug } from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import type { Service as Machines } from "@upkeep/api/machines/Service";
import { Service as Runs } from "@upkeep/api/runs/Service";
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
import { Effect, Option, Schema, Struct } from "effect";
import { CheckRunner } from "../../agents/run/Checks.ts";
import { Checkouts } from "../../checkouts/Checkouts.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import { GitHubAccess, githubFailure } from "../../runtime/GitHub.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { CiConfig, sectionKey } from "./config.ts";
import { Claim, claim, handOver } from "./investigation.ts";
import {
  Decision,
  decide,
  failureOf,
  latest,
  logLines,
  logTail,
  Red,
  redOrLimited,
  type RunInfo,
} from "./red.ts";
import { automated, Commit, ForWake, forget, wake } from "./wake.ts";

const failure = (error: GitHubError) => githubFailure("ci", error);

const failed = (message: string, transient = false) =>
  new StepFailed({ step: "ci", message, transient });

const Repository = Schema.Struct({
  default_branch: Schema.String,
  archived: Schema.Boolean,
});

const ApiRuns = Schema.Struct({
  workflow_runs: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      name: Schema.NullOr(Schema.String),
      event: Schema.String,
      status: Schema.NullOr(Schema.String),
      conclusion: Schema.NullOr(Schema.String),
      head_branch: Schema.NullOr(Schema.String),
      run_attempt: Schema.optionalKey(Schema.Number),
      html_url: Schema.String,
    }),
  ),
});

const ApiJobs = Schema.Struct({
  jobs: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      name: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
      steps: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            conclusion: Schema.NullOr(Schema.String),
          }),
        ),
      ),
    }),
  ),
});

const Thread = Schema.Struct({
  id: Schema.String,
  unread: Schema.Boolean,
  subject: Schema.Struct({ title: Schema.String, type: Schema.String }),
  repository: Schema.Struct({ full_name: Schema.String }),
});

/** A failure still open for a workflow: the commit it was reported at. */
const OpenFailure = Schema.Struct({ sha: Schema.String });

const failurePrefix = (repo: string) => `failure/${repo}/`;

/** What a red finding carries for the agent after the step. */
const Data = Schema.Struct({
  workflow: Schema.String,
  url: Schema.String,
  sha: Schema.String,
  jobs: Schema.Array(
    Schema.Struct({ name: Schema.String, steps: Schema.Array(Schema.String) }),
  ),
  logTail: Schema.String,
  ref: Schema.String,
  local: Schema.optionalKey(
    Schema.Struct({
      result: Schema.Literals(["passed", "failed", "unavailable"]),
      tail: Schema.String,
    }),
  ),
  wake: Schema.optionalKey(ForWake),
});

type Data = typeof Data.Type;

const encodeData = Schema.encodeSync(Data);
const decodeData = Schema.decodeUnknownOption(Data);

const GreenData = Schema.Struct({
  workflow: Schema.String,
  sha: Schema.String,
  branch: Schema.String,
});

const encodeGreen = Schema.encodeSync(GreenData);
const decodeGreen = Schema.decodeUnknownOption(GreenData);

const runOf = (run: (typeof ApiRuns.Type.workflow_runs)[number]): RunInfo => ({
  id: run.id,
  workflow: run.name ?? "(unnamed)",
  status: run.status ?? "queued",
  conclusion: run.conclusion,
  event: run.event,
  branch: run.head_branch ?? "",
  attempt: run.run_attempt ?? 1,
  url: run.html_url,
});

export const check = Effect.fn("ci.check")(function* (
  input: StepInput<"ci">,
  context: StepContext,
) {
  const access = yield* GitHubAccess;
  const runLog = yield* RunLog;
  const state = yield* StepState;
  const { repo, sha } = input;
  const client = yield* access.client({ repo, use: "ci" });

  const read = <A>(effect: Effect.Effect<A, GitHubError, GitHub>) =>
    effect.pipe(
      Effect.provideService(GitHub, client),
      Effect.mapError(failure),
    );

  const info = yield* read(
    Api.json({ endpoint: `repos/${repo}`, method: "GET" }, Repository),
  );

  if (info.archived) {
    yield* runLog.info(`${repo} is archived`);

    return [];
  }

  const head = yield* read(
    Api.json(
      {
        endpoint: `repos/${repo}/commits/${encodeURIComponent(info.default_branch)}`,
        method: "GET",
      },
      Commit,
    ),
  );

  const runs = yield* read(
    Api.json(
      {
        endpoint: `repos/${repo}/actions/runs`,
        method: "GET",
        query: { head_sha: sha, per_page: 100 },
      },
      ApiRuns,
    ),
  );

  const prefix = failurePrefix(repo);
  const opened = yield* state.list(prefix, OpenFailure);

  const decision = decide({
    defaultBranch: info.default_branch,
    head: head.sha,
    sha,
    runs: runs.workflow_runs.map(runOf),
    workflow: input.workflow,
    fired: context.bindings.workflow,
    open: new Map(
      opened.map((entry) => [entry.key.slice(prefix.length), entry.value.sha]),
    ),
  });

  if (Decision.$is("Nothing")(decision)) {
    yield* runLog.info(`${repo}@${sha.slice(0, 7)}: ${decision.why}`);

    return [];
  }

  if (Decision.$is("Green")(decision))
    return decision.workflows.map((workflow): Finding => ({
      key: `ci:${repo}:${workflow}:green`,
      kind: "green",
      summary: `${workflow} is green again on ${info.default_branch}`,
      repo,
      data: encodeGreen({ workflow, sha, branch: info.default_branch }),
    }));

  const reads = yield* Effect.forEach(decision.failed, (run) =>
    Effect.gen(function* () {
      const { jobs } = yield* read(
        Api.json(
          {
            endpoint: `repos/${repo}/actions/runs/${run.id}/jobs`,
            method: "GET",
            query: { filter: "latest", per_page: 100 },
          },
          ApiJobs,
        ),
      );

      const bad = jobs.filter(
        (job) =>
          job.conclusion !== null &&
          job.conclusion !== "success" &&
          job.conclusion !== "skipped",
      );

      const logs = yield* Effect.forEach(bad, (job) =>
        read(
          Api.text({
            endpoint: `repos/${repo}/actions/jobs/${job.id}/logs`,
            method: "GET",
          }),
        ).pipe(
          Effect.catchTag("StepFailed", (error) =>
            error.transient
              ? Effect.fail(error)
              : Effect.succeed(`(couldn't read its log: ${error.message})`),
          ),
        ),
      );

      return {
        run,
        jobs: bad.map((job) => ({
          name: job.name,
          steps: (job.steps ?? [])
            .filter(
              (step) =>
                step.conclusion !== null &&
                step.conclusion !== "success" &&
                step.conclusion !== "skipped",
            )
            .map((step) => step.name),
        })),
        logs,
      };
    }),
  );

  const outcome = redOrLimited(
    decision.failed,
    reads.map((each) => each.logs.join("\n")),
  );

  if (Red.$is("Limited")(outcome))
    return yield* failed(
      `${repo}@${sha.slice(0, 7)} failed only on GitHub's rate limit`,
      true,
    );

  const running = [
    ...latest(
      runs.workflow_runs
        .map(runOf)
        .filter((run) => run.branch === info.default_branch),
    ).pending,
  ].toSorted();

  return reads.map(({ run, jobs, logs }): Finding => {
    const lines = Math.max(20, Math.floor(logLines / logs.length));

    const data: Data = {
      workflow: run.workflow,
      url: run.url,
      sha,
      jobs,
      logTail: logTail(logs.join("\n")),
      ref: info.default_branch,
      wake: {
        // A red commit is the head, as a superseded one is nothing
        automated: automated(head),
        running,
        logs: logs.map((log) =>
          logTail(log).split("\n").slice(-lines).join("\n"),
        ),
      },
    };

    return {
      key: `ci:${repo}:${run.workflow}:red@${sha.slice(0, 7)}`,
      kind: "red",
      summary: `${run.workflow} ${run.conclusion ?? "failed"} on ${info.default_branch} at ${sha.slice(0, 7)}`,
      repo,
      data: encodeData(data),
    };
  });
});

/** Dismisses his unread failure notifications for the workflows that pass again. */
const dismiss = Effect.fn("ci.dismiss")(function* (
  repo: RepoSlug,
  branch: string,
  workflows: ReadonlyArray<string>,
) {
  const access = yield* GitHubAccess;
  const runLog = yield* RunLog;
  const client = yield* access.asUser();

  const read = <A>(effect: Effect.Effect<A, GitHubError, GitHub>) =>
    effect.pipe(
      Effect.provideService(GitHub, client),
      Effect.mapError(failure),
    );

  const pages = yield* read(
    Api.pages(
      { endpoint: "notifications", method: "GET", query: { per_page: 100 } },
      Schema.Array(Thread),
    ),
  );

  for (const thread of pages.flat()) {
    const about = failureOf(thread.subject.title);

    if (
      !thread.unread ||
      thread.subject.type !== "CheckSuite" ||
      thread.repository.full_name.toLowerCase() !== repo.toLowerCase() ||
      about === undefined ||
      about.branch !== branch ||
      !workflows.includes(about.workflow)
    )
      continue;

    yield* read(
      Api.empty({
        endpoint: `notifications/threads/${thread.id}`,
        method: "DELETE",
      }),
    );
    yield* runLog.info(`Dismissed "${thread.subject.title}", it passes again`);
  }
});

const greens = (findings: ReadonlyArray<Finding>) =>
  findings.flatMap((finding) => {
    const data = decodeGreen(finding.data);

    return finding.kind === "green" && Option.isSome(data) ? [data.value] : [];
  });

const reds = (findings: ReadonlyArray<Finding>) =>
  findings.flatMap((finding) => {
    const data = decodeData(finding.data);

    return finding.kind === "red" && Option.isSome(data)
      ? [{ finding, data: data.value }]
      : [];
  });

export const act = Effect.fn("ci.act")(function* (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"ci">,
  context: StepContext,
) {
  const state = yield* StepState;
  const runLog = yield* RunLog;
  const coordinators = yield* Coordinators;
  const log = yield* Log;
  const { repo, sha } = input;

  if (context.hold) {
    const held = yield* Held;
    const title = `CI on ${repo}`;
    const summary = findings.map((finding) => finding.summary).join("\n");

    const item = yield* held.hold({
      key: `${context.run}:ci:${repo}`,
      kind: "output",
      coordinator: context.coordinator,
      title,
      summary,
      choices: [],
      about: { run: context.run, repo, subject: `ci:${repo}` },
    });

    return {
      outcome: "held",
      summary: `Held ${findings.length} CI findings for ${repo}`,
      findings,
      outputs: [Output.cases.Held.make({ held: item.id, title, summary })],
      agent: false,
    } satisfies StepOutcome;
  }

  const green = greens(findings);

  if (green.length > 0) {
    const branch = green[0]?.branch ?? "main";

    yield* dismiss(
      repo,
      branch,
      green.map((each) => each.workflow),
    );

    for (const each of green)
      yield* state.remove(`${failurePrefix(repo)}${each.workflow}`);

    const open = yield* state.list(failurePrefix(repo), OpenFailure);

    // A red found alongside isn't recorded as open yet
    if (
      reds(findings).length === 0 &&
      !open.some((each) => each.value.sha === sha)
    )
      yield* forget(repo, sha);

    const routed = yield* coordinators.route({ repo });

    yield* log.append({
      key: `${context.run}:ci:${repo}:green`,
      kind: "run",
      text: `${repo} CI is green again`,
      notable: false,
      level: "info",
      coordinator: routed.coordinator,
      run: context.run,
      automation: context.automation,
    });
    yield* runLog.info(`${repo} CI is green again`);
  }

  const red = reds(findings);

  if (red.length === 0)
    return {
      outcome: green.length === 0 ? "nothing" : "done",
      summary:
        green.length === 0
          ? `No CI findings for ${repo}`
          : `${repo} CI is green again`,
      findings: [],
      outputs: [],
      agent: false,
    } satisfies StepOutcome;

  const recordOpen = Effect.forEach(
    red,
    ({ data }) =>
      state.set(`${failurePrefix(repo)}${data.workflow}`, OpenFailure, { sha }),
    { discard: true },
  );

  const woke = yield* wake(
    repo,
    sha,
    red.map(({ data }) => data),
    context,
  );

  if (Option.isSome(woke)) {
    yield* recordOpen;

    const { who, later } = woke.value;
    const names = red.map(({ data }) => data.workflow).join(", ");

    const summary = later
      ? `${names} also failed on ${repo}@${sha.slice(0, 7)}, which already woke ${who}; no second wake`
      : `Woke ${who} about ${names} failing on ${repo}@${sha.slice(0, 7)}`;

    yield* log.append({
      key: `${context.run}:ci:${repo}:woke`,
      kind: "run",
      text: summary,
      notable: true,
      level: "warn",
      coordinator: context.coordinator,
      run: context.run,
      automation: context.automation,
    });
    yield* runLog.info(summary);

    return {
      outcome: "done",
      summary,
      findings: [],
      outputs: [],
      agent: false,
    } satisfies StepOutcome;
  }

  const forAgent = red.map(({ finding, data }) =>
    Object.assign({}, finding, {
      data: encodeData(Struct.omit(data, ["wake"])),
    }),
  );

  const claimed = yield* claim(repo, sha, forAgent, context);

  if (Claim.$is("Joined")(claimed)) {
    yield* recordOpen;

    const names = reds(claimed.added).map(({ data }) => data.workflow);

    const summary =
      names.length === 0
        ? `${repo}@${sha.slice(0, 7)} is already being investigated by ${claimed.run}`
        : `${names.join(", ")} also failed on ${repo}@${sha.slice(0, 7)}, added to the investigation of ${claimed.run}`;

    if (names.length > 0)
      yield* log.append({
        key: `${context.run}:ci:${repo}:joined`,
        kind: "run",
        text: summary,
        notable: true,
        level: "warn",
        coordinator: context.coordinator,
        run: context.run,
        automation: context.automation,
      });

    yield* runLog.info(summary);

    return {
      outcome: "done",
      summary,
      findings: [],
      outputs: [],
      agent: false,
    } satisfies StepOutcome;
  }

  const config = yield* (yield* WorkerConfig)
    .section(sectionKey, CiConfig)
    .pipe(Effect.mapError((error) => failed(error.message)));

  const command = config.repos[repo]?.command ?? config.command;
  const checkouts = yield* Checkouts;
  const runner = yield* CheckRunner;

  const local = yield* Effect.scoped(
    Effect.gen(function* () {
      const worktree = yield* checkouts.worktree({
        repo,
        ref: sha,
        name: "ci",
        run: context.run,
        outside: "a commit on the default branch",
      });

      yield* checkouts.install(worktree);

      const result = yield* runner.run({
        worktree,
        repo,
        commit: sha,
        command,
        kind: "suite",
        speed: "full",
      });

      return {
        result: result.passed ? ("passed" as const) : ("failed" as const),
        tail: result.summary,
      };
    }),
  ).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        result: "unavailable" as const,
        tail: `couldn't check ${sha.slice(0, 7)} out here: ${error.message}`,
      }),
    ),
  );

  const found = (yield* handOver(repo, sha, forAgent, context)).map(
    (finding): Finding => {
      const data = decodeData(finding.data);

      return Option.isSome(data)
        ? Object.assign({}, finding, {
            data: encodeData({ ...data.value, local }),
          })
        : finding;
    },
  );

  yield* recordOpen;

  yield* runLog.warn(
    `${repo}@${sha.slice(0, 7)}: ${found.length} failed, ${command} ${local.result} here`,
  );

  return {
    outcome: "done",
    summary: `${found.length} failed ${found.length === 1 ? "workflow" : "workflows"} on ${repo}; the checks ${local.result} here`,
    findings: found,
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "ci",
  | CheckRunner
  | Checkouts
  | Checks
  | Coordinators
  | CurrentRun
  | GitHubAccess
  | Held
  | Log
  | Machines
  | RunLog
  | Runs
  | Sessions
  | StepState
  | WorkerConfig
>({ id: "ci", check, act });
