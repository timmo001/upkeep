/**
 * The `skills` step: keeping the shared skills and the repositories that
 * take them in step, by building the skills repository's own
 * `skill-maintenance` and running it. Mode `consumers` reports what a sync
 * would change in each consumer (`consumers --dry-run`, parsed here), then
 * runs it, which pushes the copies itself. Mode `changes` lands the clean
 * imports (`updates --update`, `catalogue`, `mise run validate`, one commit
 * and one push) and passes what needs an agent on: merging upstream changes
 * into local edits, reviewing a skill against a new tool release, or an
 * import that failed to validate. Under hold the imports are committed but
 * not pushed, and held as a review with their diff. A consumer that fails is
 * parked alone.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import type { ReviewDetail } from "@upkeep/api/held/Schema";
import { RepoSlug } from "@upkeep/api/ids";
import { pushNowSubject, skillsSubject } from "@upkeep/api/runs/heal";
import { Service as Runs } from "@upkeep/api/runs/Service";
import {
  defineStep,
  Output,
  type Finding,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import {
  Clock,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Path,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { keepFor } from "../../agents/run/Workspace.ts";
import { diffOf, patchOf, storedPatch } from "../../agents/run/Patch.ts";
import { semanticOf } from "../../agents/run/Semantic.ts";
import { Checkouts, type Pushed } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { withData } from "../drift/finding.ts";
import { park } from "../drift/park.ts";
import { RepoProblem } from "../drift/Problem.ts";
import {
  ChangeData,
  decodeChange,
  encodeChange,
  plan,
  ReviewReport,
  subjectOf,
  UpdateReport,
} from "./changes.ts";
import {
  type Consumer,
  parseFailures,
  parseReport,
  verdictOf,
} from "./consumers.ts";
import { SkillsConfig, sectionKey } from "./config.ts";
import {
  build,
  environment,
  failure,
  maintain,
  ofCheckouts,
  tail,
  type Built,
} from "./maintenance.ts";
import { Whose } from "../../checkouts/Checkouts.ts";

const decodeRepo = Schema.decodeUnknownOption(RepoSlug);

const ConsumerState = Schema.Struct({ syncedAt: Schema.Number });

const consumerKey = (repo: string) => `consumers/${repo}`;

const config = Effect.gen(function* () {
  const worker = yield* WorkerConfig;

  return yield* worker
    .section(sectionKey, SkillsConfig)
    .pipe(Effect.mapError((error) => failure(error.message, false)));
});

/** The shared skills repository: the section's, or for `changes` the input's. */
const skillsRepo = Effect.fn("skills.repo")(function* (
  input: StepInput<"skills">,
) {
  const settings = yield* config;

  return input.mode === "changes" && input.repo !== undefined
    ? input.repo
    : settings.repo;
});

const consumerArgs = (input: StepInput<"skills">) =>
  input.mode === "consumers" && input.repo !== undefined
    ? ["--repository", input.repo]
    : [];

/** A consumer that failed is its own repository's problem, parked alone. */
const parkFailures = Effect.fn("skills.parkFailures")(function* (
  failures: ReadonlyArray<{ readonly repo: string; readonly reason: string }>,
  hold: boolean,
) {
  for (const each of failures) {
    const repo = decodeRepo(each.repo);

    if (Option.isSome(repo))
      yield* park(
        repo.value,
        new RepoProblem({ message: `${each.repo}: failed: ${each.reason}` }),
        hold,
      );
  }
});

const checkConsumers = Effect.fn("skills.checkConsumers")(function* (
  input: StepInput<"skills">,
  context: StepContext,
) {
  const repo = yield* skillsRepo(input);

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const built = yield* build(repo, context.run);

      const ran = yield* maintain(built, [
        "consumers",
        "--dry-run",
        ...consumerArgs(input),
      ]);

      const failed = parseFailures(ran.stderr);
      const report = parseReport(ran.stdout);

      if (Result.isFailure(report))
        return yield* failure(report.failure, false);

      if (ran.exitCode !== 0 && failed.length === 0)
        return yield* failure(
          `skill-maintenance consumers exited ${ran.exitCode}: ${tail(ran)}`,
          false,
        );

      yield* parkFailures(failed, context.hold);

      if (failed.length > 0 && report.success.consumers.length === 0)
        return yield* failure(
          `Every consumer failed (${failed.length})`,
          false,
        );

      return report.success.consumers.flatMap((consumer): Array<Finding> => {
        const consumerRepo = decodeRepo(consumer.repo);

        return consumer.outcome === "would push" && Option.isSome(consumerRepo)
          ? [
              {
                key: `skills:consumers:${consumer.repo}`,
                kind: "consumer",
                summary: `${consumer.repo} would take a push to ${consumer.branch ?? "its default branch"}`,
                repo: consumerRepo.value,
                data: {
                  branch: consumer.branch ?? null,
                  details: [...consumer.details],
                },
              },
            ]
          : [];
      });
    }),
  );
});

const checkChanges = Effect.fn("skills.checkChanges")(function* (
  input: StepInput<"skills">,
  context: StepContext,
) {
  const repo = yield* skillsRepo(input);

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const built = yield* build(repo, context.run);

      const report = <A>(
        args: ReadonlyArray<string>,
        schema: Schema.Decoder<A>,
      ) =>
        Effect.gen(function* () {
          const ran = yield* maintain(built, args, { quiet: true });

          if (ran.exitCode !== 0)
            return yield* failure(
              `skill-maintenance ${args.join(" ")} exited ${ran.exitCode}: ${tail(ran)}`,
              false,
            );

          return yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(schema),
          )(ran.stdout).pipe(
            Effect.mapError((error) =>
              failure(
                `skill-maintenance ${args.join(" ")} printed something unexpected: ${error.message.split("\n")[0]}`,
                false,
              ),
            ),
          );
        });

      const updates = yield* report(["updates", "--json"], UpdateReport);

      if (updates.error !== undefined)
        return yield* failure(
          `skill-maintenance updates --json: ${updates.error}`,
          false,
        );

      const reviews = yield* report(["skill-reviews", "--json"], ReviewReport);

      return plan(updates.skills, reviews.items).map((planned): Finding => ({
        key: planned.key,
        kind: planned.data.kind,
        summary: planned.summary,
        repo,
        data: encodeChange(planned.data),
      }));
    }),
  );
});

export const check = (input: StepInput<"skills">, context: StepContext) =>
  input.mode === "consumers"
    ? checkConsumers(input, context)
    : checkChanges(input, context);

const holdAll = Effect.fn("skills.hold")(function* (
  findings: ReadonlyArray<Finding>,
  title: string,
  context: StepContext,
) {
  const held = yield* Held;
  const summary = findings.map((each) => each.summary).join("\n");

  const item = yield* held.hold({
    key: `${context.run}:skills:${title}`,
    kind: "output",
    coordinator: context.coordinator,
    title,
    summary,
    choices: [
      {
        id: "approve",
        label: "Push copies now",
        detail: "Run it for real, without the trial",
      },
      { id: "drop", label: "Drop" },
    ],
    recommendation: "approve",
    about: {
      run: context.run,
      subject: pushNowSubject(context.automation),
    },
  });

  return {
    outcome: "held",
    summary: `Held ${findings.length}: ${title}`,
    findings,
    outputs: [Output.cases.Held.make({ held: item.id, title, summary })],
    agent: false,
  } satisfies StepOutcome;
});

/** The imports as a review with their diff: Approve lands them, validated by `mise run validate`. */
export const holdChange = Effect.fn("skills.holdChange")(function* (
  findings: ReadonlyArray<Finding>,
  subject: string,
  detail: ReviewDetail,
  context: StepContext,
) {
  const held = yield* Held;

  const summary = [
    subject,
    ...findings.map((each) => each.summary),
    `Commits: ${detail.commits.map((each) => each.subject).join(", ")}`,
  ].join("\n");

  const title = `Review: ${subject}`;

  const item = yield* held.hold({
    key: `${context.run}:skills:${subject}`,
    kind: "review",
    coordinator: context.coordinator,
    title,
    summary,
    choices: [
      { id: "approve", label: "Approve & push", detail: "Land the imports" },
      { id: "drop", label: "Drop", detail: "Let them go" },
    ],
    recommendation: "approve",
    about: {
      run: context.run,
      repo: detail.repo,
      subject: skillsSubject(subject),
    },
    detail,
  });

  return {
    outcome: "held",
    summary: `Held ${findings.length}: ${title}`,
    findings,
    outputs: [Output.cases.Held.make({ held: item.id, title, summary })],
    agent: false,
  } satisfies StepOutcome;
});

const actConsumers = Effect.fn("skills.actConsumers")(function* (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"skills">,
  context: StepContext,
) {
  if (context.hold)
    return yield* holdAll(
      findings,
      "Skill copies to push to consumers",
      context,
    );

  const repo = yield* skillsRepo(input);
  const state = yield* StepState;
  const now = yield* Clock.currentTimeMillis;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const built = yield* build(repo, context.run);

      const ran = yield* maintain(
        built,
        ["consumers", ...consumerArgs(input)],
        // The copies are vendored, so a consumer's own pre-push lint would only flag their long Markdown lines
        { env: { HK: "0" } },
      );

      const failed = parseFailures(ran.stderr);
      const report = parseReport(ran.stdout);

      if (Result.isFailure(report))
        return yield* failure(report.failure, false);

      const synced = report.success.consumers.filter(
        (consumer: Consumer) => consumer.outcome === "pushed",
      );

      for (const consumer of synced)
        yield* state.set(consumerKey(consumer.repo), ConsumerState, {
          syncedAt: now,
        });

      yield* parkFailures(failed, false);

      const result = report.success.result ?? "Synced the shared skills";

      const verdict = verdictOf({
        exitCode: ran.exitCode,
        failures: failed.length,
        reported: report.success.consumers.length,
      });

      if (verdict === "crashed")
        return yield* failure(
          `skill-maintenance consumers exited ${ran.exitCode}: ${tail(ran)}`,
          false,
        );

      if (verdict === "all failed")
        return {
          outcome: "failed",
          summary: `Every consumer failed: ${result}`,
          findings,
          outputs: [],
          agent: false,
        } satisfies StepOutcome;

      return {
        outcome: "done",
        summary: result,
        findings,
        outputs: [],
        agent: false,
      } satisfies StepOutcome;
    }),
  );
});

type Landing =
  | { readonly kind: "nothing" }
  | { readonly kind: "failed"; readonly why: string }
  | { readonly kind: "committed"; readonly detail: ReviewDetail }
  | { readonly kind: "pushed"; readonly push: Pushed };

/**
 * Applies clean imports, regenerates the catalogue, validates, then commits
 * and pushes once, or under hold commits and gives the change back for a
 * review. Any failure resets the worktree and says why.
 */
const land = Effect.fn("skills.land")(function* (
  built: Built,
  names: ReadonlyArray<string>,
  subject: string,
  context: StepContext,
) {
  const checkouts = yield* Checkouts;
  const git = yield* Git.make;
  const cwd = { cwd: built.worktree.path };

  const reset = Effect.gen(function* () {
    yield* git.run(["reset", "--quiet", "--hard", "HEAD"], cwd);
    yield* git.run(["clean", "--quiet", "-fd"], cwd);
  }).pipe(Effect.mapError((error) => failure(error.message, true)));

  const failed = (why: string) =>
    reset.pipe(Effect.as({ kind: "failed", why } satisfies Landing));

  for (const name of names) {
    const ran = yield* maintain(built, [
      "updates",
      "--update",
      "--skill",
      name,
      "--no-commit",
      "--skip-review",
    ]);

    if (ran.exitCode !== 0)
      return yield* failed(
        `updating ${name} exited ${ran.exitCode}: ${tail(ran)}`,
      );
  }

  // `--update` moves the pins in skills.yml but leaves the generated
  // marketplace pinned to the old SHAs, which validation rejects as stale
  const catalogue = yield* maintain(built, ["catalogue"]);

  if (catalogue.exitCode !== 0)
    return yield* failed(
      `catalogue exited ${catalogue.exitCode}: ${tail(catalogue)}`,
    );

  const validated = yield* git
    .code("mise", ["run", "validate"], {
      cwd: built.worktree.path,
      env: environment(built),
    })
    .pipe(Effect.mapError((error) => failure(error.message, true)));

  if (validated.exitCode !== 0)
    return yield* failed(`mise run validate failed: ${tail(validated)}`);

  const made = yield* checkouts
    .commit(built.worktree, { message: subject, run: context.run })
    .pipe(Effect.mapError(ofCheckouts));

  if (Option.isNone(made)) return { kind: "nothing" } satisfies Landing;

  // Under hold nothing is pushed: what was committed goes up for review, and Approve lands it.
  // The worktree is kept so a change too big to store whole can land from it.
  if (context.hold) {
    const current = yield* CurrentRun;
    const now = yield* Clock.currentTimeMillis;

    const patch = yield* patchOf(git, built.worktree).pipe(
      Effect.mapError((error) => failure(error.message, true)),
    );

    const diff = yield* diffOf(git, built.worktree);

    const semantic = yield* semanticOf(git, built.worktree);

    // The whole message as the commit has it, which the subject asked for isn't
    const message = (yield* checkouts
      .commits(built.worktree)
      .pipe(Effect.mapError(ofCheckouts))).find(
      (each) => each.sha === made.value,
    )?.message;

    yield* checkouts.keep(
      built.worktree,
      DateTime.makeUnsafe(now + Duration.toMillis(keepFor)),
    );

    return {
      kind: "committed",
      detail: {
        repo: built.worktree.repo,
        branch: built.worktree.branch ?? built.worktree.ref,
        base: built.worktree.base,
        commits: [
          {
            sha: made.value,
            subject,
            ...(message !== undefined && { message }),
          },
        ],
        ...storedPatch(patch),
        ...diff,
        ...semantic,
        reason: "The shared skills' upstream sources moved",
        agentSummary: subject,
        worktree: built.worktree.path,
        machine: current.machine,
        validateCmd: "mise run validate",
      },
    } satisfies Landing;
  }

  const pushed = yield* checkouts
    .push(built.worktree, {
      whose: Whose.Automatic({ since: [built.worktree.base] }),
      branch: built.worktree.branch ?? built.worktree.ref,
      run: context.run,
      hold: false,
    })
    .pipe(Effect.mapError(ofCheckouts));

  if (Predicate.isTagged(pushed, "WouldPush"))
    return yield* failure("The push was held although this run isn't", false);

  return { kind: "pushed", push: pushed } satisfies Landing;
});

const actChanges = Effect.fn("skills.actChanges")(function* (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"skills">,
  context: StepContext,
) {
  const log = yield* RunLog;

  const imports: Array<{ finding: Finding; data: ChangeData }> = [];
  const passed: Array<Finding> = [];

  for (const finding of findings) {
    const data = decodeChange(finding.data);

    if (Option.isNone(data))
      return yield* failure(`Couldn't read the finding ${finding.key}`, false);

    if (data.value.kind === "import")
      imports.push({ finding, data: data.value });
    else passed.push(finding);
  }

  if (imports.length === 0)
    return {
      outcome: passed.length > 0 ? "done" : "nothing",
      summary:
        passed.length > 0
          ? `${passed.length} skills need an agent`
          : "No imports to land",
      findings: passed,
      outputs: [],
      agent: false,
    } satisfies StepOutcome;

  const repo = yield* skillsRepo(input);

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const built = yield* build(repo, context.run);

      const names = imports.flatMap((each) => each.data.skills);

      const subject = subjectOf(
        names,
        imports.every((each) => each.data.shaOnly === true),
      );

      const landing = yield* land(built, names, subject, context);

      if (landing.kind === "failed") {
        yield* log.warn(`${subject}: ${landing.why}`);

        return {
          outcome: "done",
          summary: `${subject} didn't land: ${landing.why}`,
          findings: [
            ...passed,
            ...imports.map((each): Finding =>
              withData(
                each.finding,
                encodeChange({ ...each.data, failed: landing.why }),
              ),
            ),
          ],
          outputs: [],
          agent: false,
        } satisfies StepOutcome;
      }

      if (landing.kind === "nothing")
        return {
          outcome: passed.length > 0 ? "done" : "nothing",
          summary: "The imports changed nothing",
          findings: passed,
          outputs: [],
          agent: false,
        } satisfies StepOutcome;

      if (landing.kind === "committed") {
        // Only the imports are held; the reviews go on to the agent as they would
        const held = yield* holdChange(
          imports.map((each) => each.finding),
          subject,
          landing.detail,
          context,
        );

        return { ...held, findings: passed } satisfies StepOutcome;
      }

      yield* log.info(`Pushed ${subject}`);

      return {
        outcome: "done",
        summary: `Pushed ${subject}`,
        findings: passed,
        outputs: [landing.push],
        agent: false,
      } satisfies StepOutcome;
    }),
  );
});

export const act = (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"skills">,
  context: StepContext,
) =>
  input.mode === "consumers"
    ? actConsumers(findings, input, context)
    : actChanges(findings, input, context);

export const step = defineStep<
  "skills",
  | Checkouts
  | ChildProcessSpawner.ChildProcessSpawner
  | CurrentRun
  | FileSystem.FileSystem
  | Held
  | Path.Path
  | RunLog
  | Runs
  | StepState
  | WorkerConfig
>({ id: "skills", check, act });
