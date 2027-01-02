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
import {
  Checkouts,
  PushRejected,
  type Worktree,
} from "../../checkouts/Checkouts.ts";
import type { CurrentRun } from "../../runtime/Steps.ts";
import { Host } from "../deps/Host.ts";
import { holdUnchecked, noCheck } from "../deps/apply.ts";
import {
  commandsFor,
  exec,
  failureOf,
  git,
  headOf,
  holdPush,
  limitFor,
  pushingOnce,
  readRepository,
  resetTo,
  runChecks,
  sameRepo,
  stepFailed,
  unparked,
  withReason,
} from "../deps/shared.ts";
import { SyncConfig, sectionKey } from "./config.ts";
import { Change, subject } from "./subject.ts";
import { Whose } from "../../checkouts/Checkouts.ts";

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

/** The apps a call is for, leaving archived, forked and parked ones with a line in the log. */
const targetsOf = Effect.fnUntraced(function* (
  input: StepInput<"sync">,
  source: RepoSlug,
  context: StepContext,
) {
  const host = yield* Host;

  // One app that isn't tracked is only skipped; `appsOf` fails on an empty list
  const tracked = yield* host.tracked.pipe(
    Effect.orElseSucceed((): ReadonlyArray<RepoSlug> => []),
  );

  const found = sameRepo(input.repo, source)
    ? yield* appsOf(source)
    : tracked.some((each) => sameRepo(each, input.repo))
      ? (yield* hasSyncFile(input.repo))
        ? [input.repo]
        : []
      : [];

  if (found.length === 0)
    yield* host.log.info(
      `${input.repo}: no tracked app takes anything from groundwork`,
    );

  const named = yield* unparked(found, context.automation);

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
    apps.map((app) => app.path),
  ).pipe(
    Effect.mapError((error) =>
      stepFailed(id, `groundwork's sync couldn't run: ${error.message}`),
    ),
  );

  if (out.exitCode !== 0 && out.exitCode !== 1)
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
    .worktree({
      repo: source,
      name: "sync",
      ...run,
      outside: "a nightly update",
    })
    .pipe(mapFailure);

  yield* checkouts
    .install(groundwork)
    .pipe(
      Effect.mapError((error) =>
        stepFailed(id, `${source}: ${error.command} failed: ${error.message}`),
      ),
    );

  const worktrees = yield* Effect.forEach(apps, (repo) =>
    checkouts
      .worktree({
        repo,
        name: "sync",
        ...run,
        outside: "a nightly update",
      })
      .pipe(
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
  context: StepContext,
) {
  const host = yield* Host;
  const paths = yield* Path.Path;
  const source = sourceOf(input.repo);

  if (Option.isNone(source))
    return yield* stepFailed(id, `${input.repo} has no groundwork beside it`);

  const apps = yield* targetsOf(input, source.value, context);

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
  | { readonly kind: "Current" }
  | { readonly kind: "Kept"; readonly reason: string };

const kept = (reason: string) => ({ kind: "Kept", reason }) satisfies Landed;

/**
 * Install, commit and push a worktree's changes. The checks run at the
 * commit, so they key to what is pushed and not to the base; a worktree that
 * can't install, fails them or has nothing to commit is put back to where it
 * was and returned as kept.
 */
const land = Effect.fnUntraced(function* (
  worktree: Worktree,
  message: string,
  context: StepContext,
) {
  const host = yield* Host;
  const checkouts = yield* Checkouts;
  const { repo } = worktree;
  const config = yield* host.section(sectionKey, SyncConfig);
  const mark = yield* headOf(worktree.path);

  const leave = (reason: string) =>
    resetTo(worktree.path, mark).pipe(Effect.as(kept(reason)));

  const installed = yield* checkouts.install(worktree).pipe(
    Effect.as(Option.none<string>()),
    Effect.catchTag("InstallFailed", (error) =>
      Effect.succeed(Option.some(`${error.command} failed: ${error.message}`)),
    ),
  );

  if (Option.isSome(installed)) return yield* leave(installed.value);

  const commands = yield* commandsFor(config.checks[repo], worktree.path);

  const sha = yield* checkouts.commit(worktree, {
    message,
    run: context.run,
  });

  if (Option.isNone(sha)) return kept("nothing to commit");

  if (commands.length === 0) {
    if (config.checks[repo] === undefined) return yield* leave(noCheck);

    yield* host.log.warn(
      `${repo}: its checks setting is empty, so nothing ran before the push`,
    );
  }

  const checked = yield* runChecks(worktree, commands, limitFor(config, repo));

  if (!checked.passed) return yield* leave(`checks failed: ${checked.why}`);

  const result = yield* checkouts.push(worktree, {
    whose: Whose.Automatic({ since: [worktree.base] }),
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
    /** The flagged copies, for a kept one that isn't a failure. */
    readonly paths?: ReadonlyArray<string>;
  }>;
}

const dirty = Effect.fnUntraced(function* (worktree: Worktree) {
  // A build's writes inside a submodule aren't a change; a moved one still shows
  return (
    (yield* git(worktree.path, [
      "status",
      "--porcelain",
      "--ignore-submodules=dirty",
    ])).trim() !== ""
  );
});

const rejected = (error: PushRejected) =>
  kept(
    `the push to ${error.branch} was rejected (${error.reason}): ${error.message}`,
  );

/**
 * Lands one app. A push that finds the branch moved opens the app again on
 * the new tip, runs the sync for it once more and lands that; a second
 * rejection, or one for another reason, leaves the app for an agent without
 * touching what the others pushed.
 */
const landApp = Effect.fnUntraced(function* (
  groundwork: Worktree,
  worktree: Worktree,
  message: (changes: ReadonlyArray<Change>) => string,
  changes: ReadonlyArray<Change>,
  context: StepContext,
) {
  const checkouts = yield* Checkouts;
  const { repo } = worktree;

  const settle = (target: Worktree, own: ReadonlyArray<Change>) =>
    land(target, message(own), context).pipe(
      Effect.catchTag("GitFailed", (error) =>
        Effect.succeed(kept(`${error.command} failed: ${error.message}`)),
      ),
    );

  const again = Effect.scoped(
    Effect.gen(function* () {
      const fresh = yield* checkouts.worktree({
        repo,
        name: "sync",
        run: context.run,
        outside: "a nightly update",
      });

      const own = yield* runSync(groundwork, [fresh], false);

      if (yield* dirty(groundwork)) {
        yield* resetTo(groundwork.path, yield* headOf(groundwork.path));

        return kept("groundwork's sync changed groundwork again");
      }

      if (!(yield* dirty(fresh))) return { kind: "Current" } satisfies Landed;

      return yield* settle(fresh, own);
    }),
  );

  return yield* settle(worktree, changes).pipe(
    Effect.catchTag("PushRejected", (error) =>
      error.reason === "moved"
        ? again.pipe(
            Effect.catchTag("PushRejected", (second) =>
              Effect.succeed(rejected(second)),
            ),
          )
        : Effect.succeed(rejected(error)),
    ),
  );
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

  // Groundwork lands first, so a push it loses is the only one built again from the start
  const session = Effect.scoped(
    Effect.gen(function* () {
      const opened = yield* open(source.value, apps, context);

      const changes = yield* runSync(
        opened.groundwork,
        [...opened.apps.values()],
        false,
      );

      const outputs: Array<Output> = [];
      const left: Array<Result["kept"][number]> = [];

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
          left.push({
            repo: source.value,
            reason: landed.reason,
            failure: true,
          });

          return { outputs, kept: left } satisfies Result;
        }

        if (landed.kind === "Pushed") outputs.push(landed.output);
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
          const landed = yield* landApp(
            opened.groundwork,
            worktree,
            (each) =>
              each.some((change) => change.change === "copied")
                ? subject(each, "copied")
                : "Update the groundwork sync lock",
            own,
            context,
          );

          if (landed.kind === "Pushed") outputs.push(landed.output);
          else if (landed.kind === "Kept")
            left.push({ repo, reason: landed.reason, failure: true });
        }

        const flagged = own.filter((change) => change.change === "flagged");

        if (flagged.length > 0)
          left.push({
            repo,
            reason: `${flagged.map((change) => change.path).join(", ")} changed in both the app and groundwork: move the app's edit into groundwork or a wrapper, then run groundwork's sync`,
            failure: false,
            paths: flagged.map((change) => change.path),
          });
      }

      return { outputs, kept: left } satisfies Result;
    }),
  );

  const { outputs, kept: left } = yield* pushingOnce(session).pipe(
    // Groundwork lost its push twice, so nothing was pushed and no app was touched
    Effect.catchTag("PushRejected", (error) =>
      Effect.succeed({
        outputs: [],
        kept: [
          { repo: source.value, reason: rejected(error).reason, failure: true },
        ],
      } satisfies Result),
    ),
    Effect.mapError(failureOf(id, input.repo)),
  );

  // A repository with no check is said once in Decisions: no agent could check it either
  const others = left.filter((item) => item.reason !== noCheck);

  const unchecked = left.flatMap((item) =>
    item.reason === noCheck ? [item.repo] : [],
  );

  for (const item of others)
    yield* host.log.warn(`${item.repo}: left for an agent: ${item.reason}`);

  const said: Array<Output> = [];

  for (const repo of unchecked) {
    yield* host.log.warn(`${repo}: ${noCheck}`);
    said.push(...Option.toArray(yield* holdUnchecked(repo, context)));
  }

  return summarise(findings, outputs, others, unchecked, said);
});

const summarise = (
  findings: ReadonlyArray<Finding>,
  pushed: ReadonlyArray<Output>,
  kept: Result["kept"],
  unchecked: ReadonlyArray<RepoSlug>,
  said: ReadonlyArray<Output>,
): StepOutcome => {
  const outputs = [...pushed, ...said];

  const left = kept.flatMap((item): Array<Finding> => {
    const { repo, reason } = item;

    // A copy flagged in both places keeps the key it was found under
    if (!item.failure)
      return (item.paths ?? []).map((path) => ({
        key: `sync:${repo}:${path}`,
        kind: "sync-flagged",
        summary: `${repo}: ${path}: ${reason}`,
        repo,
        data: { path, reason },
      }));

    const own = findings.filter(
      (finding) => finding.repo === repo && finding.kind !== "sync-flagged",
    );

    if (own.length > 0) return own.map((one) => withReason(one, reason));

    return [
      {
        key: `sync:${repo}:failed`,
        kind: "sync-change",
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

  if (pushed.some((output) => Predicate.isTagged(output, "Held")))
    return {
      outcome: "held",
      summary: "Held the sync pushes",
      findings: left,
      outputs,
      agent: false,
    };

  if (unchecked.length > 0 && pushed.length === 0 && left.length === 0)
    return {
      outcome: outputs.length === 0 ? "nothing" : "done",
      summary: `Pushed nothing to ${unchecked.join(", ")}: no check`,
      findings: [],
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
    summary: `Synced ${pushed.length} repositories${left.length > 0 ? `, ${left.length} copies left for an agent` : ""}`,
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
