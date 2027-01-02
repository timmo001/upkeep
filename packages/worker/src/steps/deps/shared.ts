/**
 * What the four dependency steps share: which repositories a call is for and
 * which of them are left alone, the commands that check a change and running
 * them through W3's `CheckRunner`, running a command in a worktree, one push
 * per repository (retried once on a moved branch) and holding it under
 * `hold`, and how a checkout failure reads as a step's. Nothing here knows a
 * dependency or a pin.
 */
import { Api, GitHub } from "@timmo001/effect-gh";
import { Service as Held } from "@upkeep/api/held/Service";
import type { AutomationId, Json, RepoSlug } from "@upkeep/api/ids";
import { Sha } from "@upkeep/api/ids";
import type { Fired, Park } from "@upkeep/api/runs/Schema";
import {
  Output,
  StepFailed,
  type Finding,
  type StepContext,
} from "@upkeep/api/steps";
import {
  Clock,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Result,
  Schema,
} from "effect";
import { CheckRunner, lastLines } from "../../agents/run/Checks.ts";
import {
  ForeignCommit,
  InstallFailed,
  PushRejected,
  type Worktree,
  type WouldPush,
} from "../../checkouts/Checkouts.ts";
import { faultLine, withFault } from "../../checkouts/faults.ts";
import * as Git from "../../checkouts/Git.ts";
import type { RepoSettings } from "./config.ts";
import { DepsError } from "./engine/Policy.ts";
import { Host } from "./Host.ts";

export const sameRepo = (a: string, b: string) =>
  a.toLowerCase() === b.toLowerCase();

/** The repository an event or a hand firing names, when it names one. */
export const firedRepo = (fired: Fired): RepoSlug | undefined =>
  "repo" in fired ? fired.repo : undefined;

export const stepFailed = (step: string, message: string, transient = false) =>
  new StepFailed({ step, message, transient });

const Repository = Schema.Struct({
  archived: Schema.Boolean,
  fork: Schema.Boolean,
  default_branch: Schema.String,
});

/** A repository as GitHub describes it. */
export const readRepository = Effect.fnUntraced(function* (
  step: string,
  repo: RepoSlug,
) {
  const host = yield* Host;
  const client = yield* host.github({ repo, use: "read" });

  return yield* Api.json(
    { endpoint: `repos/${repo}`, method: "GET" },
    Repository,
  ).pipe(
    Effect.provideService(GitHub, client),
    Effect.mapError((error) => host.failure(step, error)),
  );
});

export interface Target {
  readonly repo: RepoSlug;
  /** The branch GitHub calls the default. */
  readonly branch: string;
}

/** The park that leaves a repository alone for an automation right now, if one does. */
const parkOf = (
  parks: ReadonlyArray<Park>,
  repo: string,
  automation: AutomationId,
  now: number,
) =>
  parks.find(
    (park) =>
      sameRepo(park.repo, repo) &&
      (park.automation === undefined || park.automation === automation) &&
      (park.until === undefined || DateTime.toEpochMillis(park.until) > now),
  );

/**
 * The repositories out of `repos` that aren't parked for the repository or
 * this automation, each parked one left with one line in the run log. For
 * steps that act on repositories the firing didn't name, which the gate
 * doesn't check.
 */
export const unparked = Effect.fnUntraced(function* (
  repos: ReadonlyArray<RepoSlug>,
  automation: AutomationId,
) {
  const host = yield* Host;
  const parks = yield* host.parks;
  const now = yield* Clock.currentTimeMillis;
  const left: Array<RepoSlug> = [];

  for (const repo of repos) {
    const parked = parkOf(parks, repo, automation, now);

    if (parked === undefined) {
      left.push(repo);

      continue;
    }

    yield* host.log.info(`${repo}: skipped, parked: ${parked.reason}`);
  }

  return left;
});

/**
 * The repositories a call is for: the input's, else the firing's, else every
 * tracked one. Archived and forked repositories, and any not tracked, are
 * left with one line in the run log; a step over every tracked repository
 * also leaves those parked for the repository or this automation, since the
 * gate only checks the firing's own.
 */
export const targets = Effect.fnUntraced(function* (input: {
  readonly step: string;
  readonly repo: RepoSlug | undefined;
  readonly automation: AutomationId;
  readonly fired: Fired;
}) {
  const host = yield* Host;
  const named = input.repo ?? firedRepo(input.fired);

  const tracked = yield* named === undefined
    ? host.tracked
    : host.tracked.pipe(
        Effect.orElseSucceed((): ReadonlyArray<RepoSlug> => []),
      );

  const many = named === undefined;
  const candidates = many ? tracked : [named];
  const parks = many ? yield* host.parks : [];
  const now = yield* Clock.currentTimeMillis;
  const found: Array<Target> = [];

  for (const candidate of candidates) {
    // A repository named by hand goes on as it's tracked, not as typed: what
    // it's filed under is matched by its exact spelling
    const repo = tracked.find((each) => sameRepo(each, candidate));

    if (repo === undefined) {
      yield* host.log.info(`${candidate}: skipped, not tracked`);

      continue;
    }

    const parked = parkOf(parks, repo, input.automation, now);

    if (parked !== undefined) {
      yield* host.log.info(`${repo}: skipped, parked: ${parked.reason}`);

      continue;
    }

    const info = yield* readRepository(input.step, repo);

    if (info.archived || info.fork) {
      yield* host.log.info(
        `${repo}: skipped, ${info.archived ? "archived" : "a fork"}`,
      );

      continue;
    }

    found.push({ repo, branch: info.default_branch });
  }

  return found;
});

/** A failure from checkouts, git or a file as a step's: a git failure is worth another try, a rejected push (already retried once by `pushingOnce`) fails only its repository. */
export const failureOf =
  (step: string, repo: string) =>
  (error: Error): StepFailed => {
    if (error instanceof StepFailed) return error;

    if (error instanceof DepsError)
      return stepFailed(
        step,
        `${repo}: ${error.message}`,
        error.transient === true,
      );

    if (error instanceof PushRejected)
      return stepFailed(
        step,
        `${repo}: the push to ${error.branch} was rejected (${error.reason}): ${error.message}`,
      );

    if (error instanceof ForeignCommit)
      return stepFailed(
        step,
        `${repo}: ${error.sha} belongs to run ${error.run}`,
      );

    if (error instanceof InstallFailed)
      return stepFailed(
        step,
        `${repo}: ${error.command} failed: ${error.message}`,
      );

    return stepFailed(
      step,
      `${repo}: ${Predicate.isError(error) ? error.message : String(error)}`,
      error instanceof Git.GitFailed,
    );
  };

/** The outcome of one repository in a sweep. */
export interface Failed {
  readonly repo: RepoSlug;
  readonly error: StepFailed;
}

/**
 * Runs `body` for each repository, `concurrency` at a time. A repository
 * that fails doesn't stop the others; its failure is returned with the rest.
 * A transient one does, since every repository after it would hit the same
 * rate limit or lost connection and the executor retries the step after a
 * wait.
 */
export const sweep = <
  T extends { readonly repo: RepoSlug },
  A,
  E extends Error,
  R,
>(
  step: string,
  items: ReadonlyArray<T>,
  concurrency: number,
  body: (target: T) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const done: Array<A> = [];
    const failed: Array<Failed> = [];

    yield* Effect.forEach(
      items,
      (target) =>
        body(target).pipe(
          Effect.mapError(failureOf(step, target.repo)),
          Effect.matchEffect({
            onSuccess: (value) => Effect.sync(() => void done.push(value)),
            onFailure: (error) =>
              error.transient
                ? Effect.fail(error)
                : host.log
                    .error(error.message)
                    .pipe(
                      Effect.andThen(
                        Effect.sync(
                          () => void failed.push({ repo: target.repo, error }),
                        ),
                      ),
                    ),
          }),
        ),
      { concurrency, discard: true },
    );

    return { done, failed };
  });

/** Retries an attempt once when the branch moved under its push, building it again on the new tip. */
export const pushingOnce = <A, E, R>(
  attempt: Effect.Effect<A, E | PushRejected, R>,
) =>
  attempt.pipe(
    Effect.catchIf(
      (error): error is PushRejected =>
        error instanceof PushRejected && error.reason === "moved",
      () => attempt,
    ),
  );

/**
 * Tries a refused push once more before its commits are dropped, as a push
 * hook can fail for a moment. A moved branch is `pushingOnce`'s.
 */
export const refusedOnce = <A, E, R>(push: Effect.Effect<A, E, R>) =>
  push.pipe(
    Effect.retry({
      times: 1,
      while: (error) =>
        error instanceof PushRejected && error.reason !== "moved",
    }),
  );

/** The tools a worktree's own config lists. */
export const listedTools = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  const read = (name: string) =>
    fs.readFileString(`${path}/${name}`).pipe(Effect.orElseSucceed(() => ""));

  const listed = (yield* read(".tool-versions"))
    .split("\n")
    .flatMap((line) => line.match(/^\s*([^\s#]+)/)?.[1] ?? []);

  for (const name of ["mise.toml", ".mise.toml"]) {
    const text = yield* read(name);

    const parsed = yield* Effect.try(() => Bun.TOML.parse(text)).pipe(
      Effect.map(decodeTools),
      Effect.orElseSucceed(() => Option.none()),
    );

    if (Option.isSome(parsed))
      listed.push(...Object.keys(parsed.value.tools ?? {}));
  }

  return listed;
});

/**
 * `sweep`, then once more, at its end, for each repository a fault on the
 * machine stopped. A failure in the second pass is listed as its repository's
 * rather than ending the sweep, which would lose what the first did.
 */
export const sweepAgain = <
  T extends { readonly repo: RepoSlug },
  A,
  E extends Error,
  R,
>(
  step: string,
  items: ReadonlyArray<T>,
  concurrency: number,
  body: (target: T) => Effect.Effect<A, E, R>,
  fault: {
    /** What of a finished repository to try again, when the machine lost any. */
    readonly lost: (target: T, first: A) => T | undefined;
    /** Whether a repository that failed altogether did so on the machine. */
    readonly failed: (target: T, message: string) => boolean;
    /** What both attempts came to, where the first finished. */
    readonly merge: (first: A, second: A, again: T) => A;
    /** What of the first attempt still stands when the second fails, if any. */
    readonly standing: (first: A, again: T, error: StepFailed) => A | undefined;
  },
) =>
  Effect.gen(function* () {
    const host = yield* Host;

    const swept = yield* sweep(step, items, concurrency, (target) =>
      body(target).pipe(
        Effect.map((value) => ({ repo: target.repo, target, value })),
      ),
    );

    const done = new Map(swept.done.map((each) => [each.repo, each.value]));
    const failed = new Map(swept.failed.map((each) => [each.repo, each.error]));

    const stopped = [
      ...swept.done.flatMap(({ target, value }) => {
        const rest = fault.lost(target, value);

        return rest === undefined
          ? []
          : [{ target: rest, first: Option.some(value) }];
      }),
      ...items.flatMap((target) => {
        const error = failed.get(target.repo);

        return error !== undefined && fault.failed(target, error.message)
          ? [{ target, first: Option.none<A>() }]
          : [];
      }),
    ];

    for (const { target, first } of stopped) {
      yield* host.log.info(
        `${target.repo}: trying again, as a fault on the machine stopped it`,
      );

      const second = yield* body(target).pipe(
        Effect.mapError(failureOf(step, target.repo)),
        Effect.result,
      );

      if (Result.isSuccess(second)) {
        failed.delete(target.repo);
        done.set(
          target.repo,
          Option.match(first, {
            onNone: () => second.success,
            onSome: (value) => fault.merge(value, second.success, target),
          }),
        );

        continue;
      }

      yield* host.log.error(second.failure.message);

      failed.set(target.repo, second.failure);

      if (Option.isNone(first)) continue;

      const stands = fault.standing(first.value, target, second.failure);

      if (stands === undefined) done.delete(target.repo);
      else done.set(target.repo, stands);
    }

    return {
      done: [...done.values()],
      failed: [...failed].map(([repo, error]): Failed => ({ repo, error })),
    };
  });

const Tasks = Schema.Struct({
  tasks: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

const decodeTasks = Schema.decodeUnknownOption(Tasks);

const decodeTools = Schema.decodeUnknownOption(
  Schema.Struct({
    tools: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);

/** The tasks a worktree's `mise.toml` defines, and those that are files under `mise-tasks/`. */
export const miseTasks = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;

  const tasks = paths.join(path, "mise-tasks");

  const entries = yield* fs
    .readDirectory(tasks)
    .pipe(Effect.orElseSucceed((): Array<string> => []));

  // A folder groups tasks, and is one only with a `_default` of its own
  const found = yield* Effect.filter(entries, (entry) =>
    fs.stat(paths.join(tasks, entry)).pipe(
      Effect.flatMap((info) =>
        info.type === "Directory"
          ? fs.exists(paths.join(tasks, entry, "_default"))
          : Effect.succeed(true),
      ),
      Effect.orElseSucceed(() => false),
    ),
  );

  // As mise names them, without the extension
  const files = found.map((file) => paths.parse(file).name);

  for (const name of ["mise.toml", ".mise.toml"]) {
    const file = paths.join(path, name);

    if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))))
      continue;

    const text = yield* fs
      .readFileString(file)
      .pipe(Effect.orElseSucceed(() => ""));

    const parsed = yield* Effect.try(() => Bun.TOML.parse(text)).pipe(
      Effect.map(decodeTasks),
      Effect.orElseSucceed(() => Option.none()),
    );

    return Option.match(parsed, {
      onNone: () => files,
      onSome: ({ tasks }) => [...Object.keys(tasks ?? {}), ...files],
    });
  }

  return files;
});

/**
 * What to check a change with: the configured commands, else the repository's
 * `check` task where it has one. Forced, as a night's updates share a worktree
 * and mise skips a task whose sources leave out the lock file that moved.
 */
export const commandsFor = Effect.fnUntraced(function* (
  configured: ReadonlyArray<string> | undefined,
  path: string,
) {
  if (configured !== undefined) return configured;

  return (yield* miseTasks(path)).includes("check")
    ? ["mise run --force check"]
    : [];
});

/** Runs a command in a worktree to its end; only a failure to start fails. */
export const exec = Effect.fnUntraced(function* (
  path: string,
  command: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
  writable: ReadonlyArray<string> = [],
) {
  const git = yield* Git.make;

  // A repository's own tools run in the block, unless the folder is still clean
  if (command !== "git")
    return yield* git.code(command, args, {
      cwd: path,
      env: { MISE_TRUSTED_CONFIG_PATHS: path, MISE_YES: "1", CI: "1", ...env },
      writable,
    });

  return yield* git.exec(command, args, {
    cwd: path,
    env: { MISE_TRUSTED_CONFIG_PATHS: path, MISE_YES: "1", CI: "1", ...env },
  });
});

/** Runs a command in a worktree, failing with its last output when it exits non-zero. */
export const run = Effect.fnUntraced(function* (
  path: string,
  command: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
) {
  const out = yield* exec(path, command, args, env);

  if (out.exitCode === 0) return out.stdout;

  return yield* new Git.GitFailed({
    command: [command, ...args].join(" "),
    exitCode: out.exitCode,
    message: withFault(
      `${out.stdout}\n${out.stderr}`,
      (out.stderr.trim() || out.stdout.trim()).slice(-1000),
    ),
  });
});

/** `git` in a worktree, with a failing exit as an error. */
export const git = (path: string, args: ReadonlyArray<string>) =>
  run(path, "git", args);

const decodeObject = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Json),
);

/** A finding's data as an object, empty when it isn't one. */
export const objectOf = (data: Json | undefined): Record<string, Json> =>
  Option.getOrElse(decodeObject(data), () => ({}));

/** A finding with why it was left, in its summary and its data. */
export const withReason = (finding: Finding, reason: string): Finding =>
  Object.assign({}, finding, {
    summary: `${finding.summary}: ${reason}`,
    data: { ...objectOf(finding.data), reason },
  });

/** The commit a worktree is at. */
export const headOf = Effect.fnUntraced(function* (path: string) {
  return (yield* git(path, ["rev-parse", "HEAD"])).trim();
});

/** Puts a worktree back to a commit, dropping what was edited and any new files. */
export const resetTo = Effect.fnUntraced(function* (
  path: string,
  commit: string,
) {
  yield* git(path, ["reset", "--quiet", "--hard", commit]);
  yield* git(path, ["clean", "--quiet", "-fd"]);

  const fs = yield* FileSystem.FileSystem;

  // Submodules that are checked out go back too; `foreach` passes over the rest
  if (
    yield* fs
      .exists(`${path}/.gitmodules`)
      .pipe(Effect.orElseSucceed(() => false))
  )
    yield* git(path, [
      "submodule",
      "--quiet",
      "foreach",
      "--recursive",
      'git reset --quiet --hard "$sha1" && git clean --quiet -fd',
    ]);
});

/** Whether a worktree has changes to commit. */
export const dirty = Effect.fnUntraced(function* (path: string) {
  return (yield* git(path, ["status", "--porcelain"])).trim() !== "";
});

export type Checked =
  | { readonly passed: true; readonly ran: ReadonlyArray<string> }
  | { readonly passed: false; readonly command: string; readonly why: string };

/** How long each of a repository's generate and check commands may run, so one that hangs can't hold up the rest. */
export const limitFor = (config: RepoSettings, repo: string) =>
  Duration.minutes(config.timeLimitMinutes[repo] ?? 30);

/** Runs commands through `CheckRunner`, stopping at the first that fails. */
export const runChecks = Effect.fnUntraced(function* (
  worktree: Worktree,
  commands: ReadonlyArray<string>,
  limit: Duration.Duration,
  kind: "test" | "suite" = "suite",
) {
  const runner = yield* CheckRunner;

  const commit = yield* headOf(worktree.path).pipe(
    Effect.mapError((error) => stepFailed("checks", error.message)),
  );

  const sha = yield* Schema.decodeUnknownEffect(Sha)(commit).pipe(
    Effect.mapError((error) => stepFailed("checks", error.message)),
  );

  for (const command of commands) {
    const result = yield* runner.run({
      worktree,
      repo: worktree.repo,
      commit: sha,
      command,
      kind,
      speed: "full",
      limit,
    });

    if (!result.passed)
      return {
        passed: false,
        command,
        why: faultLine(result.summary) ?? lastLine(result.summary),
      } satisfies Checked;
  }

  return { passed: true, ran: commands } satisfies Checked;
});

/** The last line of some output with text on it, for a one-line reason. */
export const lastLine = (summary: string) =>
  lastLines(summary).split("\n").at(-1) ?? "no output";

/** Holds a push: the run's held item for it, and the output that says so. */
export const holdPush = Effect.fnUntraced(function* (input: {
  readonly step: string;
  readonly context: StepContext;
  readonly repo: RepoSlug;
  readonly would: WouldPush;
}) {
  const held = yield* Held;
  const { would, repo, context } = input;

  const item = yield* held.hold({
    key: `${context.run}:${input.step}:${repo}`,
    kind: "output",
    coordinator: context.coordinator,
    title: would.title,
    summary: would.summary,
    choices: [],
    about: { run: context.run, repo, subject: `${input.step}:${repo}` },
  });

  return Output.cases.Held.make({
    held: item.id,
    title: would.title,
    summary: would.summary,
  });
});
