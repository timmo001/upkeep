/**
 * The `stalled-updates` step: take over dependency update pull requests, from
 * Renovate or Dependabot, whose checks all finished and some failed. `check`
 * searches each repository's open ones, leaves a repository where Renovate
 * still runs (the reading `deps` applies by), leaves drafts, forks, conflicting and
 * still-running ones with why in the run log, and gives one finding for each
 * the rest. It reads the pull request with a `read` token and its workflow
 * runs with a `ci` one; a token GitHub refuses fails the step, for a heal. `act` squashes each onto a worktree of the default branch,
 * installs against its lockfile, checks it and commits it with the pull
 * request's title, one after another, pushes once, then closes each that
 * landed, first linking the commit in a comment where Upkeep's App is
 * installed. One whose checks fail here too is reset and kept for an agent.
 * Under `hold` nothing is pushed, closed or commented.
 */
import { Api, GitHub, Search, Workflow } from "@timmo001/effect-gh";
import type { Service as Held } from "@upkeep/api/held/Service";
import type { RepoSlug } from "@upkeep/api/ids";
import {
  defineStep,
  Output,
  type Finding,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Effect, FileSystem, Option, Path, Predicate, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { CheckRunner } from "../../agents/run/Checks.ts";
import { Checkouts } from "../../checkouts/Checkouts.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { Host } from "../deps/Host.ts";
import { holdUnchecked, noCheck } from "../deps/apply.ts";
import { leftToRenovate } from "../deps/plan.ts";
import {
  commandsFor,
  git,
  headOf,
  holdPush,
  limitFor,
  pushingOnce,
  resetTo,
  runChecks,
  sameRepo,
  sweep,
  targets,
  withReason,
  type Target,
} from "../deps/shared.ts";
import { StalledConfig, sectionKey } from "./config.ts";
import {
  checksOf,
  leftBecause,
  PullRequest,
  updaterOf,
  updaters,
} from "./pr.ts";
import { Whose } from "../../checkouts/Checkouts.ts";

const id = "stalled-updates";

const keyOf = (repo: string, number: number) => `stalled:${repo}:${number}`;

/** A refused or missing token as `githubFailure` words it: 401 and 403 say the same for every pull request. */
const refusedToken = /\(HTTP 40[13]\)/;

interface Query {
  readonly author: string;
  readonly scope: { readonly owner: string } | { readonly repo: string };
}

/** Every open update pull request in the repositories, by repository and number. */
const open = Effect.fnUntraced(function* (repos: ReadonlyArray<Target>) {
  const host = yield* Host;
  const client = yield* host.user;
  const single = repos.length === 1 ? repos[0] : undefined;

  const owners = [
    ...new Set(repos.map(({ repo }) => repo.split("/")[0] ?? "")),
  ].toSorted();

  const queries = updaters.flatMap((author): Array<Query> =>
    single === undefined
      ? owners.map((owner) => ({ author, scope: { owner } }))
      : [{ author, scope: { repo: single.repo } }],
  );

  const found = yield* Effect.forEach(queries, ({ author, scope }) =>
    ("repo" in scope
      ? Search.prs({
          author,
          state: "open",
          archived: false,
          limit: 1000,
          repo: scope.repo,
        })
      : Search.prs({
          author,
          state: "open",
          archived: false,
          limit: 1000,
          owner: [scope.owner],
        })
    ).pipe(
      Effect.provideService(GitHub, client),
      Effect.mapError((error) => host.failure(id, error)),
    ),
  );

  return found
    .flat()
    .map((item) => ({
      repo: item.repository.nameWithOwner,
      number: item.number,
    }))
    .filter(({ repo }) => repos.some((target) => sameRepo(target.repo, repo)));
});

export const check = Effect.fn("stalled.check")(function* (
  input: StepInput<"stalled-updates">,
  context: StepContext,
) {
  const host = yield* Host;
  const current = yield* CurrentRun;

  const repos = yield* targets({
    step: id,
    repo: input.repo,
    automation: context.automation,
    fired: current.fired,
  });

  if (repos.length === 0) return [];

  const found = yield* open(repos);
  const ours: Array<Target> = [];

  for (const target of repos) {
    if (!found.some(({ repo }) => sameRepo(target.repo, repo))) continue;

    const why = yield* leftToRenovate(id, target.repo, target.branch);

    if (Option.isNone(why)) ours.push(target);
    else yield* host.log.info(`${target.repo}: left, ${why.value}`);
  }

  const candidates = found.filter(({ repo }) =>
    ours.some((target) => sameRepo(target.repo, repo)),
  );

  const findings: Array<Finding> = [];
  let left = 0;

  for (const { repo, number } of candidates) {
    const target = repos.find((each) => sameRepo(each.repo, repo));

    if (target === undefined) continue;

    const client = yield* host.github({ repo: target.repo, use: "read" });
    const runClient = yield* host.github({ repo: target.repo, use: "ci" });

    const looked = yield* Effect.gen(function* () {
      const pr = yield* Api.json(
        { endpoint: `repos/${repo}/pulls/${number}`, method: "GET" },
        PullRequest,
      ).pipe(Effect.provideService(GitHub, client));

      const runs = yield* Workflow.list({
        repo,
        commit: pr.head.sha,
        limit: 50,
      }).pipe(Effect.provideService(GitHub, runClient));

      return { pr, checks: checksOf(runs) };
    }).pipe(
      Effect.mapError((error) => host.failure(id, error)),
      Effect.catch((error) =>
        // A token GitHub refuses is the same for every pull request, so it
        // fails the step for a heal to see, not one warning for each
        error.transient || refusedToken.test(error.message)
          ? Effect.fail(error)
          : host.log
              .warn(`${repo}#${number}: couldn't be read: ${error.message}`)
              .pipe(Effect.as(undefined)),
      ),
    );

    if (looked === undefined) continue;

    const because = leftBecause(looked.pr, looked.checks);

    if (because !== undefined) {
      left += 1;
      yield* host.log.info(`${repo}#${number}: left, ${because}`);

      continue;
    }

    findings.push({
      key: keyOf(target.repo, number),
      kind: "stalled-pr",
      summary: `${looked.pr.title} (${target.repo}#${number}), whose checks failed`,
      repo: target.repo,
      data: {
        number,
        title: looked.pr.title,
        url: looked.pr.html_url,
        updater: updaterOf(looked.pr),
        sha: looked.pr.head.sha,
      },
    });
  }

  yield* host.log.info(
    `${candidates.length} open update pull requests: ${findings.length} stalled, ${left} left`,
  );

  return findings;
});

/** What one pull request came to in a repository's worktree. */
type Taken =
  | { readonly kind: "Landed"; readonly number: number; readonly sha: string }
  | { readonly kind: "Closed"; readonly number: number }
  | { readonly kind: "Kept"; readonly number: number; readonly reason: string };

/** A pull request whose update landed but which couldn't be commented on and closed. */
interface Unclosed {
  readonly number: number;
  readonly reason: string;
}

const Subject = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
});

const decodeSubject = Schema.decodeUnknownOption(Subject);

const numberOf = (finding: Finding): number | undefined =>
  Option.getOrUndefined(
    Option.map(decodeSubject(finding.data), ({ number }) => number),
  );

/**
 * Closes a bot's pull request, first saying where its update landed. Where
 * Upkeep's App isn't installed the comment would be the user's own, so it's
 * closed without one, and there's no output to give.
 */
const close = Effect.fnUntraced(function* (
  repo: RepoSlug,
  number: number,
  body: string,
) {
  const host = yield* Host;
  const client = yield* host.github({ repo, use: "comment" });
  const asApp = yield* host.appInstalled(repo);

  yield* Effect.gen(function* () {
    if (asApp)
      yield* Api.empty({
        endpoint: `repos/${repo}/issues/${number}/comments`,
        method: "POST",
        body: { body },
      });

    yield* Api.empty({
      endpoint: `repos/${repo}/pulls/${number}`,
      method: "PATCH",
      body: { state: "closed" },
    });
  }).pipe(
    Effect.provideService(GitHub, client),
    Effect.mapError((error) => host.failure(id, error)),
  );

  if (asApp)
    return Option.some(Output.cases.Comment.make({ repo, number, body }));

  yield* host.log.info(
    `${repo}#${number}: closed without a comment, as Upkeep's GitHub App isn't installed there`,
  );

  return Option.none<Output>();
});

/** One repository's pull requests: squash, check and commit each, push once, then close what landed. */
const takeOverIn = Effect.fnUntraced(function* (
  repo: RepoSlug,
  findings: ReadonlyArray<Finding>,
  context: StepContext,
) {
  const host = yield* Host;
  const checkouts = yield* Checkouts;
  const config = yield* host.section(sectionKey, StalledConfig);

  const attempt = Effect.scoped(
    Effect.gen(function* () {
      const worktree = yield* checkouts.worktree({
        repo,
        name: "stalled",
        run: context.run,
      });

      const taken: Array<Taken> = [];

      for (const finding of findings) {
        const number = numberOf(finding);

        if (number === undefined) continue;

        const mark = yield* headOf(worktree.path);

        const keep = (reason: string) =>
          resetTo(worktree.path, mark).pipe(
            Effect.andThen(host.log.warn(`${repo}#${number}: kept: ${reason}`)),
            Effect.andThen(
              Effect.sync(
                () => void taken.push({ kind: "Kept", number, reason }),
              ),
            ),
          );

        const sha = yield* checkouts.fetchRef(repo, `refs/pull/${number}/head`);

        // GitHub can report a pull request as mergeable before it has checked, so a conflict found here is left for the updater to rebase
        const merged = yield* git(worktree.path, [
          "merge",
          "--squash",
          "--quiet",
          sha,
        ]).pipe(
          Effect.as(true),
          Effect.catchTag("GitFailed", () =>
            resetTo(worktree.path, mark).pipe(Effect.as(false)),
          ),
        );

        if (!merged) {
          yield* keep(
            "it conflicts with the default branch, so its updater rebases it",
          );

          continue;
        }

        const staged = (yield* git(worktree.path, [
          "diff",
          "--cached",
          "--name-only",
        ])).trim();

        if (staged === "") {
          yield* host.log.info(
            `${repo}#${number}: already on the default branch`,
          );
          taken.push({ kind: "Closed", number });

          continue;
        }

        const installed = yield* checkouts.install(worktree).pipe(
          Effect.as(Option.none<string>()),
          Effect.catchTag("InstallFailed", (error) =>
            Effect.succeed(
              Option.some(`${error.command} failed: ${error.message}`),
            ),
          ),
        );

        if (Option.isSome(installed)) {
          yield* keep(installed.value);

          continue;
        }

        const commands = yield* commandsFor(config.checks[repo], worktree.path);

        // Its checks already failed, so without a check here a push is a guess
        if (commands.length === 0) {
          yield* keep(
            config.checks[repo] === undefined
              ? noCheck
              : "it has no check or build task to try the update here",
          );

          continue;
        }

        const title = Option.match(decodeSubject(finding.data), {
          onNone: () => finding.summary,
          onSome: (subject) => subject.title,
        });

        // Committed before it's checked, so the checks key to the commit that would be pushed and not to the base
        const committed = yield* checkouts.commit(worktree, {
          message: title,
          run: context.run,
        });

        if (Option.isNone(committed)) {
          yield* keep("nothing was left to commit");

          continue;
        }

        const checked = yield* runChecks(
          worktree,
          commands,
          limitFor(config, repo),
        );

        if (!checked.passed) {
          yield* keep(`checks failed: ${checked.why}`);

          continue;
        }

        taken.push({ kind: "Landed", number, sha: committed.value });
      }

      if (!taken.some((one) => one.kind === "Landed"))
        return { taken, branch: worktree.branch ?? "main" };

      const result = yield* checkouts.push(worktree, {
        whose: Whose.Automatic({ since: [worktree.base] }),
        branch: worktree.branch ?? "main",
        run: context.run,
        hold: context.hold,
      });

      return { taken, branch: worktree.branch ?? "main", result };
    }),
  );

  const landed = yield* pushingOnce(attempt);
  const outputs: Array<Output> = [];
  const unclosed: Array<Unclosed> = [];

  if (landed.result !== undefined) {
    if (Predicate.isTagged(landed.result, "WouldPush")) {
      outputs.push(
        yield* holdPush({ step: id, context, repo, would: landed.result }),
      );

      return {
        repo,
        outputs,
        taken: landed.taken,
        unclosed,
        closed: 0,
        held: true,
      };
    }

    outputs.push(Output.cases.Push.make(landed.result));
  }

  let closed = 0;

  for (const one of landed.taken) {
    if (one.kind === "Kept") continue;

    if (context.hold) continue;

    // The push has landed, so a pull request that can't be closed is reported and the rest go on
    const said = yield* close(
      repo,
      one.number,
      one.kind === "Landed"
        ? `Upkeep took this update over after its checks failed here, and pushed it to \`${landed.branch}\` in https://github.com/${repo}/commit/${one.sha}.`
        : `Upkeep closed this: \`${landed.branch}\` already has this update.`,
    ).pipe(
      Effect.map(Option.some),
      Effect.catch((error) =>
        host.log
          .error(
            `${repo}#${one.number}: couldn't comment on or close it: ${error.message}`,
          )
          .pipe(
            Effect.andThen(
              Effect.sync(() => {
                unclosed.push({ number: one.number, reason: error.message });

                return Option.none<Option.Option<Output>>();
              }),
            ),
          ),
      ),
    );

    if (Option.isSome(said)) {
      closed++;
      outputs.push(...Option.toArray(said.value));
    }
  }

  return {
    repo,
    outputs,
    taken: landed.taken,
    unclosed,
    closed,
    held: false,
  };
});

export const act = Effect.fn("stalled.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"stalled-updates">,
  context: StepContext,
) {
  const byRepo = new Map<RepoSlug, Array<Finding>>();

  for (const finding of findings) {
    if (finding.repo === undefined) continue;

    byRepo.set(finding.repo, [...(byRepo.get(finding.repo) ?? []), finding]);
  }

  const repos = [...byRepo.keys()].toSorted().map((repo) => ({ repo }));

  const { done, failed } = yield* sweep(id, repos, 4, ({ repo }) =>
    takeOverIn(repo, byRepo.get(repo) ?? [], context),
  );

  // A repository with no check is said once in Decisions, and no agent gets its pull requests
  const unchecked = done.flatMap((each) =>
    each.taken.some((one) => one.kind === "Kept" && one.reason === noCheck)
      ? [each.repo]
      : [],
  );

  const said: Array<Output> = [];

  for (const repo of unchecked)
    said.push(...Option.toArray(yield* holdUnchecked(repo, context)));

  return summarise(findings, done, failed, unchecked, said);
});

const summarise = (
  findings: ReadonlyArray<Finding>,
  done: ReadonlyArray<{
    readonly repo: RepoSlug;
    readonly outputs: ReadonlyArray<Output>;
    readonly taken: ReadonlyArray<Taken>;
    readonly unclosed: ReadonlyArray<Unclosed>;
    readonly closed: number;
    readonly held: boolean;
  }>,
  failed: ReadonlyArray<{
    readonly repo: RepoSlug;
    readonly error: { readonly message: string };
  }>,
  unchecked: ReadonlyArray<RepoSlug>,
  said: ReadonlyArray<Output>,
): StepOutcome => {
  const outputs = [...done.flatMap((each) => each.outputs), ...said];
  const closed = done.reduce((sum, each) => sum + each.closed, 0);

  const reasons = new Map(
    done.flatMap((each) => [
      ...each.taken.flatMap((one): Array<readonly [string, string]> =>
        one.kind === "Kept" && one.reason !== noCheck
          ? [[`${each.repo}#${one.number}`, one.reason]]
          : [],
      ),
      ...each.unclosed.map((one): readonly [string, string] => [
        `${each.repo}#${one.number}`,
        `its update landed, but it couldn't be closed: ${one.reason}`,
      ]),
    ]),
  );

  const failures = new Map(
    failed.map((each) => [each.repo, each.error.message] as const),
  );

  const left = findings.flatMap((finding): Array<Finding> => {
    const number = numberOf(finding);

    const reason =
      reasons.get(`${finding.repo}#${number}`) ??
      (finding.repo === undefined ? undefined : failures.get(finding.repo));

    return reason === undefined ? [] : [withReason(finding, reason)];
  });

  if (failed.length > 0)
    return {
      outcome: "failed",
      summary: `Couldn't take over updates in ${failed.map((each) => each.repo).join(", ")}: ${failed.map((each) => each.error.message).join("; ")}`,
      findings: left,
      outputs,
      agent: false,
    };

  if (done.some((each) => each.held))
    return {
      outcome: "held",
      summary: "Held the pushes of taken over updates",
      findings: left,
      outputs,
      agent: false,
    };

  if (
    unchecked.length > 0 &&
    left.length === 0 &&
    closed === 0 &&
    outputs.length === said.length
  )
    return {
      outcome: outputs.length === 0 ? "nothing" : "done",
      summary: `Pushed nothing to ${unchecked.join(", ")}: no check`,
      findings: [],
      outputs,
      agent: false,
    };

  if (outputs.length === 0 && left.length === 0 && closed === 0)
    return {
      outcome: "nothing",
      summary: "No stalled update to take over",
      findings: [],
      outputs,
      agent: false,
    };

  return {
    outcome: "done",
    summary: `Took over ${closed} stalled updates${left.length > 0 ? `, ${left.length} left for an agent` : ""}`,
    findings: left,
    outputs,
    agent: false,
  };
};

export const step = defineStep<
  "stalled-updates",
  | Host
  | Held
  | Checkouts
  | CheckRunner
  | CurrentRun
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
>({ id, check, act });
