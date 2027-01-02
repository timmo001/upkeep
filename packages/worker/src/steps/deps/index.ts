/**
 * The `deps` step: keep a repository's dependencies up to date by the
 * policy its updater config sets (Renovate's, read, never run). `check` reads
 * a worktree of the default branch, finds the groups of updates and one
 * finding for each group Upkeep owns, and for lock file maintenance when it
 * is due; groups the updater automerges are only logged. `act`, in the
 * repositories whose config on that branch turns Renovate off, applies each
 * group in order, refreshes the lockfile, runs the regression check when the
 * rules say so and the checks, and commits it, or resets it and keeps it for
 * the agent step; then pushes once. With nothing to check a repository by,
 * nothing is pushed or left for an agent, and it is held for you once.
 * Elsewhere it reports what it would do and edits nothing.
 */
import { GitHub } from "@timmo001/effect-gh";
import type { Service as Held } from "@upkeep/api/held/Service";
import type { Json, RepoSlug } from "@upkeep/api/ids";
import {
  defineStep,
  Output,
  type Finding,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Effect, Layer, Option, Predicate } from "effect";
import type { FileSystem, Path } from "effect";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import type { CheckRunner } from "../../agents/run/Checks.ts";
import {
  Checkouts,
  WouldPush,
  type Worktree,
} from "../../checkouts/Checkouts.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import {
  type Applied,
  applyGroup,
  holdUnchecked,
  maintainLockfiles,
  noCheck,
} from "./apply.ts";
import { onMachine } from "../../checkouts/faults.ts";
import { DepsConfig, sectionKey } from "./config.ts";
import { Datasources } from "./engine/Datasources.ts";
import { Updaters } from "./engine/Updaters.ts";
import { Host } from "./Host.ts";
import * as Lock from "./lock.ts";
import {
  describe,
  maintenanceBranch,
  maintenanceDue,
  maintenanceOwner,
  maintenanceSubject,
  planRepository,
} from "./plan.ts";
import {
  holdPush,
  listedTools,
  objectOf,
  pushingOnce,
  refusedOnce,
  sweep,
  sweepAgain,
  targets,
  withReason,
  type Failed,
} from "./shared.ts";
import { Whose } from "../../checkouts/Checkouts.ts";

const id = "deps";

const keyOf = (repo: string, name: string) => `deps:${repo}:${name}`;

/** What the engine needs around it, over one client for the repository. */
const environment = (client: GitHub["Service"]) =>
  Layer.mergeAll(
    Datasources.layer.pipe(Layer.provide(Layer.succeed(GitHub, client))),
    Updaters.layer,
  );

/** A plan over a worktree of the default branch. */
const planned = (repo: RepoSlug, worktree: Worktree) =>
  planRepository({
    repo,
    branch: worktree.branch ?? "main",
    path: worktree.path,
  });

/** Runs the engine over one read client for the repository. */
const withEngine = <A, E, R>(repo: RepoSlug, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const client = yield* host.github({ repo, use: "read" });

    return yield* effect.pipe(
      Effect.provide(environment(client)),
      Effect.provideService(GitHub, client),
    );
  });

const findingOf = (
  repo: RepoSlug,
  name: string,
  summary: string,
  data: Json,
): Finding => ({
  key: keyOf(repo, name),
  kind: "deps-group",
  summary,
  repo,
  data,
});

/** One repository's findings: a group Upkeep owns each, and lock file maintenance when it's due. */
const inspect = Effect.fnUntraced(function* (target: {
  readonly repo: RepoSlug;
}) {
  const host = yield* Host;
  const checkouts = yield* Checkouts;
  const { repo } = target;

  return yield* withEngine(
    repo,
    Effect.scoped(
      Effect.gen(function* () {
        const worktree = yield* checkouts.worktree({ repo, name: "deps" });
        const plan = yield* planned(repo, worktree);

        if (Option.isNone(plan)) {
          yield* host.log.info(`${repo}: no dependency updater config`);

          return [] satisfies ReadonlyArray<Finding>;
        }

        const { groups, policy } = plan.value;

        const found = groups
          .filter((group) => group.owner === "upkeep")
          .map((group) =>
            findingOf(repo, group.branch, group.name, {
              name: group.name,
              branch: group.branch,
              updates: [...new Set(group.updates.map(describe))],
            }),
          );

        if (
          policy.maintenance !== undefined &&
          maintenanceOwner(policy) === "upkeep" &&
          (yield* maintenanceDue(worktree.path, policy.maintenance.everyDays))
        )
          found.push(
            findingOf(repo, maintenanceBranch, maintenanceSubject, {
              name: maintenanceSubject,
              branch: maintenanceBranch,
              updates: [],
            }),
          );

        return found;
      }),
    ),
  );
});

export const check = Effect.fn("deps.check")(function* (
  input: StepInput<"deps">,
  context: StepContext,
) {
  const current = yield* CurrentRun;

  const repos = yield* targets({
    step: id,
    repo: input.repo,
    automation: context.automation,
    fired: current.fired,
  });

  const { done, failed } = yield* sweep(id, repos, 2, inspect);

  const [first] = failed;

  // One repository whose config can't be read fails the step; among many it is logged and the rest go on
  if (first !== undefined && done.flat().length === 0)
    return yield* first.error;

  return done.flat();
});

/** What one repository's apply came to. */
interface Result {
  readonly repo: RepoSlug;
  readonly outputs: ReadonlyArray<Output>;
  readonly pushed: boolean;
  /** What a held run would have pushed, held once both attempts are in. */
  readonly would?: WouldPush | undefined;
  readonly kept: ReadonlyArray<Finding>;
  /** Something was left unpushed for want of a check. */
  readonly unchecked: boolean;
}

const reportOf = (repo: string, findings: ReadonlyArray<Finding>) =>
  [
    `Dependency updates for ${repo}, which Upkeep doesn't apply yet:`,
    "",
    ...findings.flatMap((finding) => {
      const { updates } = objectOf(finding.data);

      return [
        `- ${finding.summary}`,
        ...(Array.isArray(updates)
          ? updates.map((line) => `  - ${String(line)}`)
          : []),
      ];
    }),
  ].join("\n");

/** One repository: apply what was found, or report it, then push once. */
const applyIn = Effect.fnUntraced(function* (
  repo: RepoSlug,
  findings: ReadonlyArray<Finding>,
  context: StepContext,
  /** Filled with the tools the repository's own config lists. */
  tools: Array<string>,
) {
  const host = yield* Host;
  const checkouts = yield* Checkouts;
  const config = yield* host.section(sectionKey, DepsConfig);
  const wanted = new Map(findings.map((finding) => [finding.key, finding]));

  const attempt = Effect.scoped(
    Effect.gen(function* () {
      const worktree = yield* checkouts.worktree({
        repo,
        name: "deps",
        run: context.run,
        outside: "a nightly update",
      });

      tools.push(...(yield* listedTools(worktree.path)));

      const plan = yield* planned(repo, worktree);

      // Only the config on the branch being updated opts a repository in
      if (Option.isNone(plan) || plan.value.policy.updaterRuns)
        return undefined;

      // The tools and what is installed now, before the edits change the manifests
      yield* checkouts.install(worktree);

      const kept: Array<Finding> = [];
      const mise = yield* Lock.usesMise(worktree.path);
      let committed = 0;
      let unchecked = false;

      /** What an applied change leaves: a commit to push, a finding for the agent, or a repository to say has no check. */
      const note = (finding: Finding, applied: Applied) => {
        if (applied.kind === "Committed") committed += 1;

        if (applied.kind !== "Kept") return;

        if (applied.reason === noCheck) unchecked = true;
        else kept.push(withReason(finding, applied.reason));
      };

      for (const group of plan.value.groups) {
        const finding = wanted.get(keyOf(repo, group.branch));

        if (finding === undefined || group.owner !== "upkeep") continue;

        note(
          finding,
          yield* applyGroup({
            repo,
            worktree,
            group,
            policy: plan.value.policy,
            config,
            context,
            mise,
            checkouts,
          }),
        );
      }

      const maintenance = wanted.get(keyOf(repo, maintenanceBranch));

      // Its config is read again here, and may have turned maintenance off since
      if (
        maintenance !== undefined &&
        plan.value.policy.maintenance === undefined
      )
        yield* host.log.info(`${repo}: lock file maintenance is off now`);
      else if (maintenance !== undefined)
        note(
          maintenance,
          yield* maintainLockfiles({
            repo,
            worktree,
            policy: plan.value.policy,
            config,
            context,
            mise,
            checkouts,
          }),
        );

      if (committed === 0) return { kept, unchecked };

      const result = yield* refusedOnce(
        checkouts.push(worktree, {
          whose: Whose.Automatic({ since: [worktree.base] }),
          branch: worktree.branch ?? "main",
          run: context.run,
          hold: context.hold,
        }),
      );

      return { kept, unchecked, result };
    }),
  );

  const landed = yield* withEngine(repo, pushingOnce(attempt));

  if (landed === undefined) {
    yield* host.log.info(`${repo}: Renovate isn't off, so reporting only`);

    return {
      repo,
      outputs: [
        Output.cases.Report.make({
          id: `deps:${repo}`,
          title: `Dependency updates for ${repo}`,
          markdown: reportOf(repo, findings),
        }),
      ],
      pushed: false,
      kept: [],
      unchecked: false,
    } satisfies Result;
  }

  const said = landed.unchecked
    ? Option.toArray(yield* holdUnchecked(repo, context))
    : [];

  if (landed.result === undefined)
    return {
      repo,
      outputs: said,
      pushed: false,
      kept: landed.kept,
      unchecked: landed.unchecked,
    } satisfies Result;

  if (Predicate.isTagged(landed.result, "WouldPush"))
    return {
      repo,
      outputs: said,
      pushed: false,
      would: landed.result,
      kept: landed.kept,
      unchecked: landed.unchecked,
    } satisfies Result;

  return {
    repo,
    outputs: [Output.cases.Push.make(landed.result), ...said],
    pushed: true,
    kept: landed.kept,
    unchecked: landed.unchecked,
  } satisfies Result;
});

/** Nothing of a held push lands, so a second attempt builds beside the first and both are to be pushed. */
const together = (first?: WouldPush, second?: WouldPush) => {
  if (first === undefined || second === undefined) return first ?? second;

  const summary = `${first.summary}\n${second.summary}`;

  return WouldPush.make({
    title: first.title.replace(/\d+/, String(summary.split("\n").length)),
    summary,
  });
};

const listed = (repos: ReadonlyArray<string>) => repos.join(", ");

const summarise = (
  done: ReadonlyArray<Result>,
  failed: ReadonlyArray<Failed>,
  findings: ReadonlyArray<Finding>,
): StepOutcome => {
  const outputs = done.flatMap((result) => result.outputs);
  const kept = done.flatMap((result) => result.kept);
  const pushed = done.flatMap((result) => (result.pushed ? [result.repo] : []));

  const held = done.flatMap((result) =>
    result.would === undefined ? [] : [result.repo],
  );

  const unchecked = done.flatMap((result) =>
    result.unchecked && !result.pushed ? [result.repo] : [],
  );

  if (failed.length > 0)
    return {
      outcome: "failed",
      summary: `Couldn't update ${listed(failed.map((each) => each.repo))}: ${failed.map((each) => each.error.message).join("; ")}`,
      // A repository that finished once has already said what of it was left
      findings: [
        ...kept,
        ...findings.filter(
          (finding) =>
            failed.some((each) => each.repo === finding.repo) &&
            !done.some((each) => each.repo === finding.repo),
        ),
      ],
      outputs,
      agent: false,
    };

  if (held.length > 0)
    return {
      outcome: "held",
      summary: `Held the updates for ${listed(held)}`,
      findings: kept,
      outputs,
      agent: false,
    };

  if (unchecked.length > 0 && pushed.length === 0 && kept.length === 0)
    return {
      outcome: outputs.length === 0 ? "nothing" : "done",
      summary: `Pushed nothing to ${listed(unchecked)}: no check`,
      findings: [],
      outputs,
      agent: false,
    };

  if (outputs.length === 0 && kept.length === 0)
    return {
      outcome: "nothing",
      summary: "Nothing to update",
      findings: [],
      outputs,
      agent: false,
    };

  return {
    outcome: "done",
    summary:
      pushed.length > 0
        ? `Pushed updates to ${listed(pushed)}${kept.length > 0 ? `, ${kept.length} left for an agent` : ""}`
        : kept.length > 0
          ? `${kept.length} updates left for an agent`
          : "Reported what it would update",
    findings: kept,
    outputs,
    agent: false,
  };
};

export const act = Effect.fn("deps.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"deps">,
  context: StepContext,
) {
  const byRepo = new Map<RepoSlug, Array<Finding>>();

  for (const finding of findings) {
    if (finding.repo === undefined) continue;

    byRepo.set(finding.repo, [...(byRepo.get(finding.repo) ?? []), finding]);
  }

  const repos = [...byRepo.keys()]
    .toSorted()
    .map((repo) => ({ repo, wanted: byRepo.get(repo) ?? [] }));

  const tools = new Map<RepoSlug, Array<string>>();

  const machine = (repo: RepoSlug, text: string) =>
    onMachine(text, tools.get(repo) ?? []);

  const { done, failed } = yield* sweepAgain(
    id,
    repos,
    1,
    ({ repo, wanted }) => {
      const listed: Array<string> = [];

      tools.set(repo, listed);

      return applyIn(repo, wanted, context, listed).pipe(
        Effect.map((result): Result => result),
      );
    },
    {
      lost: ({ repo, wanted }, first) => {
        const lost = new Set(
          first.kept
            .filter((finding) => machine(repo, finding.summary))
            .map((finding) => finding.key),
        );

        return lost.size === 0
          ? undefined
          : { repo, wanted: wanted.filter((each) => lost.has(each.key)) };
      },
      failed: ({ repo }, message) => machine(repo, message),
      merge: (first, second, { wanted }) => {
        const retried = new Set(wanted.map((finding) => finding.key));

        return {
          repo: second.repo,
          outputs: [...first.outputs, ...second.outputs],
          pushed: first.pushed || second.pushed,
          would: together(first.would, second.would),
          kept: [
            ...first.kept.filter((finding) => !retried.has(finding.key)),
            ...second.kept,
          ],
          unchecked: first.unchecked || second.unchecked,
        };
      },
      standing: (first, { wanted }, error) => ({
        ...first,
        kept: first.kept.map((finding) => {
          const retried = wanted.find((each) => each.key === finding.key);

          return retried === undefined
            ? finding
            : withReason(retried, error.message);
        }),
      }),
    },
  );

  const results = yield* Effect.forEach(done, (result) =>
    result.would === undefined
      ? Effect.succeed(result)
      : holdPush({
          step: id,
          context,
          repo: result.repo,
          would: result.would,
        }).pipe(
          Effect.map((output): Result => ({
            ...result,
            outputs: [output, ...result.outputs],
          })),
        ),
  );

  return summarise(results, failed, findings);
});

export const step = defineStep<
  "deps",
  | Host
  | Held
  | Checkouts
  | CheckRunner
  | CurrentRun
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
>({ id, check, act });
