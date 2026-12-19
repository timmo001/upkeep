/**
 * The `sync` step: keep the copies apps take from groundwork in step with it,
 * through groundwork's own sync. `repo` is groundwork, which syncs every app
 * (a repository with a `sync.json` at its root), or one app. `check` puts
 * worktrees of groundwork and the apps side by side and runs the sync with
 * `--check`, one finding for each copy that would be copied, carried back or
 * flagged. `act` runs it for real: edits an app made to a copy are carried
 * back into groundwork, checked and pushed first, then each app with new
 * copies is checked and pushed. A copy edited in the app and changed in
 * groundwork both is flagged: the sync leaves it alone and it stays a finding
 * for an agent.
 */
import { GitHub, Repository, Search } from "@timmo001/effect-gh";
import type { Service as Held } from "@upkeep/api/held/Service";
import { RepoSlug } from "@upkeep/api/ids";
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
import { Checkouts, type Worktree } from "../../checkouts/Checkouts.ts";
import type { CurrentRun } from "../../runtime/Steps.ts";
import { Host } from "../deps/Host.ts";
import {
  commandsFor,
  exec,
  failureOf,
  git,
  holdPush,
  pushingOnce,
  readRepository,
  runChecks,
  sameRepo,
  stepFailed,
} from "../deps/shared.ts";
import { SyncConfig, sectionKey } from "./config.ts";
import { Change, subject } from "./subject.ts";

const id = "sync";

/** The file at an app's root that names what it takes from groundwork. */
export const syncFile = "sync.json";

const decodeRepo = Schema.decodeUnknownOption(RepoSlug);

const Report = Schema.Struct({ changes: Schema.Array(Change) });

/** The repository holding groundwork, beside the apps in the same account. */
const sourceOf = (repo: RepoSlug) => {
  const [owner = ""] = repo.split("/");

  return decodeRepo(`${owner}/groundwork`);
};

/** Whether a repository has a `sync.json` at its root. */
const hasSyncFile = Effect.fnUntraced(function* (repo: RepoSlug) {
  const host = yield* Host;
  const client = yield* host.github({ repo, use: "read" });

  return yield* Repository.readFile({ repo, path: syncFile }).pipe(
    Effect.provideService(GitHub, client),
    Effect.as(true),
    Effect.catchTag("GitHubHttpError", (error) =>
      error.status === 404 ? Effect.succeed(false) : Effect.fail(error),
    ),
    Effect.mapError((error) => host.failure(id, error)),
  );
});

/** Every tracked app: code search for `sync.json` at a root, and tracked repositories that have one. */
const appsOf = Effect.fnUntraced(function* (source: RepoSlug) {
  const host = yield* Host;
  const tracked = yield* host.tracked;
  const [owner = ""] = source.split("/");
  const client = yield* host.user;

  const searched = yield* Search.code({
    query: "items",
    owner,
    filename: syncFile,
    limit: 1000,
  }).pipe(
    Effect.provideService(GitHub, client),
    Effect.mapError((error) => host.failure(id, error)),
  );

  const found = new Map<string, RepoSlug>();

  for (const result of searched) {
    const repo = decodeRepo(result.repository.nameWithOwner);

    if (result.path === syncFile && Option.isSome(repo))
      found.set(repo.value.toLowerCase(), repo.value);
  }

  const read = yield* Effect.forEach(
    tracked.filter((repo) => !found.has(repo.toLowerCase())),
    (repo) =>
      hasSyncFile(repo).pipe(
        Effect.catch((error) =>
          error.transient
            ? Effect.fail(error)
            : host.log
                .warn(
                  `${repo}: couldn't look for ${syncFile}: ${error.message}`,
                )
                .pipe(Effect.as(false)),
        ),
        Effect.map((has) => (has ? [repo] : [])),
      ),
    { concurrency: 4 },
  );

  for (const repo of read.flat()) found.set(repo.toLowerCase(), repo);

  return [...found.values()]
    .filter(
      (repo) =>
        !sameRepo(repo, source) && tracked.some((each) => sameRepo(each, repo)),
    )
    .toSorted();
});

/** The apps a call is for, leaving archived and forked ones with a line in the log. */
const targetsOf = Effect.fnUntraced(function* (
  input: StepInput<"sync">,
  source: RepoSlug,
) {
  const host = yield* Host;
  const tracked = yield* host.tracked;

  const named = sameRepo(input.repo, source)
    ? yield* appsOf(source)
    : tracked.some((each) => sameRepo(each, input.repo))
      ? (yield* hasSyncFile(input.repo))
        ? [input.repo]
        : []
      : [];

  if (named.length === 0)
    yield* host.log.info(
      `${input.repo}: no tracked app takes anything from groundwork`,
    );

  const apps: Array<RepoSlug> = [];

  for (const repo of named) {
    const info = yield* readRepository(id, repo);

    if (info.archived || info.fork) {
      yield* host.log.info(
        `${repo}: skipped, ${info.archived ? "archived" : "a fork"}`,
      );

      continue;
    }

    apps.push(repo);
  }

  return apps;
});

/**
 * Runs groundwork's sync CLI over the apps and decodes what it changed. It
 * exits 1 when it flags a copy, having still made the rest of its changes, so
 * only a different exit fails the step.
 */
const runSync = Effect.fnUntraced(function* (
  groundwork: Worktree,
  apps: ReadonlyArray<Worktree>,
  check: boolean,
) {
  const out = yield* exec(
    groundwork.path,
    "mise",
    [
      "exec",
      "--",
      "bun",
      "packages/sync/src/cli.ts",
      "run",
      "--json",
      ...(check ? ["--check"] : []),
      ...apps.flatMap((app) => ["--app", app.path]),
    ],
    {
      GROUNDWORK_DIR: groundwork.path,
      MISE_TRUSTED_CONFIG_PATHS: [groundwork, ...apps]
        .map((each) => each.path)
        .join(":"),
    },
  ).pipe(
    Effect.mapError((error) =>
      stepFailed(id, `groundwork's sync couldn't run: ${error.message}`),
    ),
  );

  if (Number(out.exitCode) > 1)
    return yield* stepFailed(
      id,
      `groundwork's sync exited with ${out.exitCode}: ${out.stderr.trim().split("\n").slice(-20).join("\n")}`,
    );

  const { changes } = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Report),
  )(out.stdout).pipe(
    Effect.mapError((error) =>
      stepFailed(
        id,
        `groundwork's sync printed something unexpected: ${error.message}`,
      ),
    ),
  );

  return changes;
});

/** Every worktree the step needs, in the scope that closes them. */
const open = Effect.fnUntraced(function* (
  source: RepoSlug,
  apps: ReadonlyArray<RepoSlug>,
  context?: StepContext,
) {
  const checkouts = yield* Checkouts;
  const run = context === undefined ? {} : { run: context.run };

  const mapFailure = Effect.mapError((error: { readonly message: string }) =>
    stepFailed(id, error.message, true),
  );

  const groundwork = yield* checkouts
    .worktree({ repo: source, name: "sync", ...run })
    .pipe(mapFailure);

  yield* checkouts
    .install(groundwork)
    .pipe(
      Effect.mapError((error) =>
        stepFailed(id, `${source}: ${error.command} failed: ${error.message}`),
      ),
    );

  const worktrees = yield* Effect.forEach(apps, (repo) =>
    checkouts.worktree({ repo, name: "sync", ...run }).pipe(
      mapFailure,
      Effect.map((worktree) => [repo, worktree] as const),
    ),
  );

  return { groundwork, apps: new Map(worktrees) };
});

/** The repository whose worktree the sync named by its path. */
const appOf = (
  apps: ReadonlyMap<RepoSlug, Worktree>,
  path: string,
  resolve: (path: string) => string,
) => {
  for (const [repo, worktree] of apps)
    if (resolve(worktree.path) === resolve(path)) return repo;

  return undefined;
};

export const check = Effect.fn("sync.check")(function* (
  input: StepInput<"sync">,
) {
  const host = yield* Host;
  const paths = yield* Path.Path;
  const source = sourceOf(input.repo);

  if (Option.isNone(source))
    return yield* stepFailed(id, `${input.repo} has no groundwork beside it`);

  const apps = yield* targetsOf(input, source.value);

  if (apps.length === 0) return [];

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const opened = yield* open(source.value, apps);

      const changes = yield* runSync(
        opened.groundwork,
        [...opened.apps.values()],
        true,
      );

      const findings: Array<Finding> = [];

      for (const change of changes) {
        const repo = appOf(opened.apps, change.app, paths.resolve);

        if (repo === undefined) continue;

        const line = `${repo}: ${change.path} ${change.change}, ${change.reason}`;

        yield* change.change === "flagged"
          ? host.log.warn(line)
          : host.log.info(line);

        findings.push({
          key: `sync:${repo}:${change.path}`,
          kind: change.change === "flagged" ? "sync-flagged" : "sync-change",
          summary: `${change.path} ${change.change}: ${change.reason}`,
          repo,
          data: {
            item: change.item,
            path: change.path,
            change: change.change,
            reason: change.reason,
          },
        });
      }

      return findings;
    }),
  );
});

type Landed =
  | { readonly kind: "Pushed"; readonly output: Output }
  | { readonly kind: "Kept"; readonly reason: string };

/** Check, commit and push a worktree's changes. */
const land = Effect.fnUntraced(function* (
  worktree: Worktree,
  message: string,
  context: StepContext,
) {
  const host = yield* Host;
  const checkouts = yield* Checkouts;
  const { repo } = worktree;
  const config = yield* host.section(sectionKey, SyncConfig);
  const commands = yield* commandsFor(config.checks[repo], worktree.path);

  if (commands.length === 0)
    yield* host.log.warn(
      `${repo}: has no check or build task, so nothing ran before the push`,
    );

  const checked = yield* runChecks(worktree, commands);

  if (!checked.passed)
    return {
      kind: "Kept",
      reason: `checks failed: ${checked.why}`,
    } satisfies Landed;

  yield* git(worktree.path, ["add", "--all"]);

  const sha = yield* checkouts.commit(worktree, {
    message,
    run: context.run,
  });

  if (Option.isNone(sha))
    return { kind: "Kept", reason: "nothing to commit" } satisfies Landed;

  const result = yield* checkouts.push(worktree, {
    branch: worktree.branch ?? "main",
    run: context.run,
    hold: context.hold,
  });

  if (Predicate.isTagged(result, "WouldPush"))
    return {
      kind: "Pushed",
      output: yield* holdPush({
        step: id,
        context,
        repo,
        would: result,
      }),
    } satisfies Landed;

  yield* host.log.info(`${repo}: pushed "${message}"`);

  return {
    kind: "Pushed",
    output: Output.cases.Push.make(result),
  } satisfies Landed;
});

interface Result {
  readonly outputs: ReadonlyArray<Output>;
  /** What stays for an agent, and whether it is a failure rather than a flagged copy. */
  readonly kept: ReadonlyArray<{
    readonly repo: RepoSlug;
    readonly reason: string;
    readonly failure: boolean;
  }>;
}

const dirty = Effect.fnUntraced(function* (worktree: Worktree) {
  return (yield* git(worktree.path, ["status", "--porcelain"])).trim() !== "";
});

export const act = Effect.fn("sync.act")(function* (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"sync">,
  context: StepContext,
) {
  const host = yield* Host;
  const paths = yield* Path.Path;
  const source = sourceOf(input.repo);

  if (Option.isNone(source))
    return yield* stepFailed(id, `${input.repo} has no groundwork beside it`);

  const apps = [
    ...new Set(findings.flatMap((finding) => finding.repo ?? [])),
  ].toSorted();

  const attempt = Effect.scoped(
    Effect.gen(function* () {
      const opened = yield* open(source.value, apps, context);

      const changes = yield* runSync(
        opened.groundwork,
        [...opened.apps.values()],
        false,
      );

      const outputs: Array<Output> = [];
      const kept: Array<Result["kept"][number]> = [];

      const carried = changes.some(
        (change) => change.change === "carried back",
      );

      // The carried-back edits go to groundwork first, so no app is pushed a copy groundwork doesn't have
      if (carried) {
        const landed = yield* land(
          opened.groundwork,
          subject(changes, "carried back"),
          context,
        );

        if (landed.kind === "Kept") {
          kept.push({
            repo: source.value,
            reason: landed.reason,
            failure: true,
          });

          return { outputs, kept } satisfies Result;
        }

        outputs.push(landed.output);
      } else if (yield* dirty(opened.groundwork)) {
        return yield* stepFailed(
          id,
          "groundwork's sync changed groundwork without carrying an edit back",
        );
      }

      for (const [repo, worktree] of opened.apps) {
        const own = changes.filter(
          (change) => appOf(opened.apps, change.app, paths.resolve) === repo,
        );

        if (yield* dirty(worktree)) {
          const landed = yield* land(
            worktree,
            own.some((change) => change.change === "copied")
              ? subject(own, "copied")
              : "Update the groundwork sync lock",
            context,
          ).pipe(
            Effect.catchTag("GitFailed", (error) =>
              Effect.succeed({
                kind: "Kept",
                reason: `${error.command} failed: ${error.message}`,
              } satisfies Landed),
            ),
          );

          if (landed.kind === "Pushed") outputs.push(landed.output);
          else kept.push({ repo, reason: landed.reason, failure: true });
        }

        const flagged = own.filter((change) => change.change === "flagged");

        if (flagged.length > 0)
          kept.push({
            repo,
            reason: `${flagged.map((change) => change.path).join(", ")} changed in both the app and groundwork: move the app's edit into groundwork or a wrapper, then run groundwork's sync`,
            failure: false,
          });
      }

      return { outputs, kept } satisfies Result;
    }),
  );

  const { outputs, kept } = yield* pushingOnce(attempt).pipe(
    Effect.mapError(failureOf(id, input.repo)),
  );

  for (const item of kept)
    yield* host.log.warn(`${item.repo}: left for an agent: ${item.reason}`);

  return summarise(findings, outputs, kept);
});

const summarise = (
  findings: ReadonlyArray<Finding>,
  outputs: ReadonlyArray<Output>,
  kept: Result["kept"],
): StepOutcome => {
  const left = kept.flatMap(({ repo, reason }): Array<Finding> => {
    const found = findings.find((finding) => finding.repo === repo);

    return [
      {
        key: found?.key ?? `sync:${repo}`,
        kind: "sync-flagged",
        summary: `${repo}: ${reason}`,
        repo,
        data: { reason },
      },
    ];
  });

  const failed = kept.filter((item) => item.failure);

  if (failed.length > 0)
    return {
      outcome: "failed",
      summary: `Couldn't sync ${failed.map((item) => item.repo).join(", ")}: ${failed.map((item) => item.reason).join("; ")}`,
      findings: left,
      outputs,
      agent: false,
    };

  if (outputs.some((output) => Predicate.isTagged(output, "Held")))
    return {
      outcome: "held",
      summary: "Held the sync pushes",
      findings: left,
      outputs,
      agent: false,
    };

  if (outputs.length === 0 && left.length === 0)
    return {
      outcome: "nothing",
      summary: "Every copy is current",
      findings: [],
      outputs,
      agent: false,
    };

  return {
    outcome: "done",
    summary: `Synced ${outputs.length} repositories${left.length > 0 ? `, ${left.length} copies left for an agent` : ""}`,
    findings: left,
    outputs,
    agent: false,
  };
};

export const step = defineStep<
  "sync",
  | Host
  | Held
  | Checkouts
  | CheckRunner
  | CurrentRun
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
>({ id, check, act });
