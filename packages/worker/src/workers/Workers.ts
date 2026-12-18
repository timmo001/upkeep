/**
 * Workers: agent sessions Upkeep's coordinator agent starts for parts of a
 * task, either headless on this machine's OpenCode service or in a terminal
 * pane through a pane connector, here or on another machine. One call makes
 * the worktree, starts the agent and sends its prompt; the rest list, read,
 * prompt and stop them. A headless worker on another machine is that
 * machine's own, started and driven there through `Remote`. These aren't
 * Upkeep's own worker, which runs jobs.
 */
import { homedir } from "node:os";
import { GitHub } from "@timmo001/effect-gh";
import { Gh } from "@timmo001/effect-gh/cli";
import type { Api, Channel, Domain } from "@upkeep/api";
import {
  Cause,
  Clock,
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  Schema,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { run } from "../Command";
import { reason } from "../Failure";
import { usesMise } from "../jobs/bump";
import { defaultBranch } from "../jobs/worktree-agent";
import { RunLog } from "../RunLog";
import * as Worktrees from "../Worktrees";
import { Headless, type HeadlessWorker } from "./Headless";
import { Inspection, StartInput, StopResult, Worker } from "./Shapes";
import {
  type PaneTarget,
  type PaneWorker,
  Panes,
  WorkerFailed,
  WorkerKind,
  WorkerState,
} from "./Panes";

export { WorkerFailed, WorkerKind, WorkerState };

export { Inspection, StartInput, StopResult, Worker };

/** One part of a split swarm: its own title, prompt and optionally model, always in a worktree of its own. */
export const SwarmPart = Schema.Struct({
  title: Schema.String.check(Schema.isMinLength(1)),
  prompt: Schema.String.check(Schema.isMinLength(1)),
  repo: Schema.String,
  kind: Schema.optionalKey(WorkerKind),
  pane: Schema.optionalKey(Schema.Boolean),
  model: Schema.optionalKey(Schema.String),
  variant: Schema.optionalKey(Schema.String),
});

export interface SwarmPart extends Schema.Schema.Type<typeof SwarmPart> {}

/**
 * A swarm: `parts` to split a task into independent pieces that run in
 * parallel, or one `prompt` run `runs` times in parallel to compare the
 * results, each run on its own `models` entry when given.
 */
export const SwarmInput = Schema.Struct({
  parts: Schema.optionalKey(Schema.Array(SwarmPart)),
  prompt: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  repo: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  runs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 5 })),
  ),
  models: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        model: Schema.String,
        variant: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

export interface SwarmInput extends Schema.Schema.Type<typeof SwarmInput> {}

const splitNote =
  "You are one of several workers, each given a separate part of a larger task in a worktree of its own. Do only this part, leave what the other parts cover alone, and don't try to reach the other workers.";

const compareNote = (runs: number) =>
  `You are one of ${runs} workers given this same task in separate worktrees, so the results can be compared. Don't push, open a pull request or merge. Commit your work on this branch and end with a short summary of what you changed and why; the coordinator picks one run.`;

/** The workers a swarm starts: one per part, or the same prompt once per run. */
export const swarmStarts = (
  input: SwarmInput,
): ReadonlyArray<StartInput> | WorkerFailed => {
  if ((input.parts === undefined) === (input.prompt === undefined))
    return new WorkerFailed({
      message:
        "Give one of parts, to split the task into independent pieces, or prompt with runs and repo, to run the same task to compare",
    });

  if (input.parts !== undefined) {
    if (input.parts.length < 2)
      return new WorkerFailed({
        message:
          "A split swarm needs at least two parts; use worker_start for one",
      });

    return input.parts.map((part) => ({
      kind: part.kind ?? "opencode",
      prompt: `${part.prompt}\n\n${splitNote}`,
      repo: part.repo,
      title: part.title,
      ...(part.pane !== undefined && { pane: part.pane }),
      ...(part.model !== undefined && { model: part.model }),
      ...(part.variant !== undefined && { variant: part.variant }),
    }));
  }

  const models = input.models ?? [];
  const runs = input.runs ?? models.length;

  if (runs < 2 || runs > 5)
    return new WorkerFailed({
      message: "A compare swarm takes runs, from 2 to 5, or two or more models",
    });

  if (models.length > 0 && models.length !== runs)
    return new WorkerFailed({
      message: `Give a model for each of the ${runs} runs, or none`,
    });

  if (input.repo === undefined)
    return new WorkerFailed({
      message: "A compare swarm needs repo, so each run gets a worktree",
    });

  const prompt = `${input.prompt ?? ""}\n\n${compareNote(runs)}`;
  const title = input.title?.trim() || "Upkeep swarm";

  return Array.from({ length: runs }, (_, index) => {
    const model = models[index];

    return {
      kind: "opencode" as const,
      prompt,
      repo: input.repo ?? "",
      title: `${title} (run ${index + 1} of ${runs})`,
      ...(model !== undefined && {
        model: model.model,
        ...(model.variant !== undefined && { variant: model.variant }),
      }),
    };
  });
};

/**
 * The links that tie started workers to their task: the calling session
 * first, when it's known, so the dashboard nests the workers under it, then
 * each worker by its headless session or its pane, with its machine when
 * it's on another. A repeated kind and ref is left out.
 */
export const taskLinksOf = (
  workers: ReadonlyArray<Worker>,
  caller: string | null,
): ReadonlyArray<Api.TaskLinkInput> => {
  const links: ReadonlyArray<Api.TaskLinkInput> = [
    ...(caller === null ? [] : [{ kind: "session" as const, ref: caller }]),
    ...workers.flatMap((worker): ReadonlyArray<Api.TaskLinkInput> => {
      if (worker.mode === "headless" && worker.session !== null)
        return [
          {
            kind: "session",
            ref: worker.session,
            ...(worker.machine !== null && { machine: worker.machine }),
          },
        ];

      if (worker.pane === null) return [];

      return [
        {
          kind: "pane",
          ref: worker.pane,
          ...(worker.machine !== null && { machine: worker.machine }),
        },
      ];
    }),
  ];

  return links.filter(
    (link, index) =>
      links.findIndex(
        (other) => other.kind === link.kind && other.ref === link.ref,
      ) === index,
  );
};

const splitLines = (text: string) =>
  text.split("\n").filter((line) => line.trim() !== "");

/**
 * One worker: a headless one by its session, or one in a pane by its id or
 * agent name, each with its machine when it's on another.
 */
export type Target =
  | { readonly session: string; readonly machine?: string | null | undefined }
  | { readonly pane: string; readonly machine?: string | null | undefined };

/**
 * The sessions and panes open tasks link to, which a coordinator may have
 * taken on. A session on another machine isn't one this machine can ask, so
 * it's left out here.
 */
export const takenOf = (
  tasks: ReadonlyArray<Domain.Task>,
): ReadonlyArray<Target> =>
  tasks.flatMap((task) =>
    task.links.flatMap((link): ReadonlyArray<Target> => {
      if (link.kind === "session")
        return link.machine === null ? [{ session: link.ref }] : [];

      return link.kind === "pane"
        ? [{ pane: link.ref, machine: link.machine }]
        : [];
    }),
  );

/** Whether a worker is one of `taken`, by session, or by pane id or name on its machine. */
export const isTaken = (
  taken: ReadonlyArray<Target>,
  worker: Pick<Worker, "mode" | "session" | "pane" | "name" | "machine">,
): boolean =>
  taken.some((target) =>
    "session" in target
      ? worker.mode === "headless" && target.session === worker.session
      : worker.mode === "pane" &&
        (target.machine ?? null) === worker.machine &&
        (target.pane === worker.pane || target.pane === worker.name),
  );

/** The target given by a tool's flat input, which must name one of session or pane. */
export const targetOf = (input: {
  readonly session?: string | undefined;
  readonly pane?: string | undefined;
  readonly machine?: string | undefined;
}): Target | WorkerFailed => {
  if (input.session !== undefined && input.pane === undefined)
    return { session: input.session, machine: input.machine ?? null };

  if (input.pane !== undefined && input.session === undefined)
    return { pane: input.pane, machine: input.machine ?? null };

  return new WorkerFailed({
    message:
      "Give one of session, for a headless worker, or pane, its pane id or agent name, with machine for one on another machine",
  });
};

export const RestartResult = Schema.Struct({
  /** Whether the restart was scheduled; it runs a few seconds after. */
  restarted: Schema.Boolean,
  /** How long it waited for the other sessions to go idle. */
  waitedSeconds: Schema.Finite,
  /** The sessions still running when it gave up, empty once restarted. */
  stillRunning: Schema.Array(Schema.String),
});

export interface RestartResult extends Schema.Schema.Type<
  typeof RestartResult
> {}

/**
 * Why a worktree must be kept rather than removed, from `git status
 * --porcelain` and the commits on HEAD that no remote has, or null when
 * nothing in it would be lost.
 */
export const keepReason = (status: string, unpushed: string) =>
  status.trim() !== ""
    ? "it has changes that aren't committed"
    : unpushed.trim() !== ""
      ? "it has commits that aren't pushed"
      : null;

/** The start of the name of every worktree a worker gets, as `Worktrees.forAgent("worker")` names it. */
const worktreeName = "upkeep-agent-worker-";

/** How many lines `read` gives by default. */
const readLines = 40;

const fromHeadless = (worker: HeadlessWorker): Worker => ({
  mode: "headless",
  kind: "opencode",
  session: worker.session,
  pane: null,
  name: null,
  machine: null,
  directory: worker.directory,
  title: worker.title,
  state: worker.state,
});

const fromPane = (worker: PaneWorker): Worker => ({
  mode: "pane",
  kind: worker.kind,
  session: worker.session,
  pane: worker.pane,
  name: worker.name,
  machine: worker.machine,
  directory: worker.directory,
  title: worker.title,
  state: worker.state,
});

const paneTarget = (target: {
  readonly pane: string;
  readonly machine?: string | null | undefined;
}): PaneTarget => ({ pane: target.pane, machine: target.machine ?? null });

/** Fail with what it was doing and why, keeping a `WorkerFailed` as it is. */
const failing =
  (doing: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((error) =>
        error instanceof WorkerFailed
          ? error
          : new WorkerFailed({
              message: `Couldn't ${doing}: ${reason(Cause.fail(error))}`,
            }),
      ),
    );

/**
 * Poll for the sessions running a turn, other than the caller's own, until
 * there are none, then restart the service; give up at the timeout.
 */
export const restartWhenIdle = Effect.fn("Workers.restart")(function* (
  service: {
    readonly running: () => Effect.Effect<ReadonlyArray<string>, WorkerFailed>;
    readonly restartSoon: () => Effect.Effect<void, WorkerFailed>;
  },
  options: {
    readonly session: string | null;
    readonly timeoutSeconds: number;
    readonly pollSeconds: number;
  },
): Effect.fn.Return<RestartResult, WorkerFailed> {
  const others = service
    .running()
    .pipe(
      Effect.map((running) => running.filter((id) => id !== options.session)),
    );

  const started = yield* Clock.currentTimeMillis;

  const waited = Effect.map(
    Clock.currentTimeMillis,
    (now) => (now - started) / 1000,
  );

  let busy = yield* others;

  while (busy.length > 0) {
    const elapsed = yield* waited;

    if (elapsed >= options.timeoutSeconds)
      return { restarted: false, waitedSeconds: elapsed, stillRunning: busy };

    yield* Effect.sleep(`${options.pollSeconds * 1000} millis`);
    busy = yield* others;
  }

  yield* service.restartSoon();

  return {
    restarted: true,
    waitedSeconds: yield* waited,
    stillRunning: [],
  };
});

export class Workers extends Context.Service<
  Workers,
  {
    /** Make the worktree when there's one to make, start the agent and send its prompt. */
    readonly start: (input: StartInput) => Effect.Effect<Worker, WorkerFailed>;
    /**
     * The workers Upkeep started: headless and in panes on this machine, and
     * in panes on each of `machines`. A machine that couldn't be asked is
     * listed in `unreachable` with why.
     */
    readonly list: (input: {
      readonly machines?: ReadonlyArray<string> | undefined;
      /** Sessions and panes taken on, listed with the ones Upkeep started. */
      readonly taken?: ReadonlyArray<Target> | undefined;
    }) => Effect.Effect<
      {
        readonly workers: ReadonlyArray<Worker>;
        readonly unreachable: ReadonlyArray<{
          readonly machine: string | null;
          readonly reason: string;
        }>;
      },
      WorkerFailed
    >;
    readonly get: (target: Target) => Effect.Effect<Worker, WorkerFailed>;
    /** What it said last headless, or the last lines of its pane. */
    readonly read: (
      target: Target,
      options?: { readonly lines?: number | undefined },
    ) => Effect.Effect<
      { readonly worker: Worker; readonly text: string },
      WorkerFailed
    >;
    /** Send it another prompt. */
    readonly send: (
      target: Target,
      text: string,
    ) => Effect.Effect<Worker, WorkerFailed>;
    /**
     * Look at a worker as a swarm compares it: its state and last words, and
     * its branch, uncommitted changes, unpushed commits and diff stat when
     * it works in a worktree Upkeep made here.
     */
    readonly inspect: (
      target: Target,
    ) => Effect.Effect<Inspection, WorkerFailed>;
    /**
     * Bring a worker to the front in the Herdr window: a pane worker is
     * focused directly, and a headless worker is focused in the terminal
     * already running its session, or gets a new one running it. One on
     * another machine opens there through hc, as the dashboard opens any
     * session there, in `about`'s directory, which that machine's Upkeep
     * knows and this one doesn't.
     */
    readonly focus: (
      target: Target,
      about?: {
        readonly directory: string | null;
        readonly title: string | null;
      },
    ) => Effect.Effect<Worker, WorkerFailed>;
    /**
     * Stop it: a headless one is interrupted and archived, a pane one has its
     * pane and workspace closed. With `removeWorktree` its worktree goes too,
     * unless it has work in it that isn't committed and pushed, which only
     * `discard` removes as well.
     */
    readonly stop: (
      target: Target,
      options?: {
        readonly removeWorktree?: boolean | undefined;
        readonly discard?: boolean | undefined;
        /** It was taken on, not started by Upkeep, so it's Upkeep's to stop all the same. */
        readonly taken?: boolean | undefined;
      },
    ) => Effect.Effect<StopResult, WorkerFailed>;
    /**
     * Where a session on this machine runs and the order its workers start
     * in, or null when it has none.
     */
    /**
     * A new worker's worktree of `repo`'s checkout here, on `branch`
     * (`upkeep/worker-<id>` by default), for a pane worker a coordinator on
     * another machine starts here.
     */
    readonly worktree: (input: {
      readonly repo: string;
      readonly branch?: string | undefined;
    }) => Effect.Effect<
      { readonly directory: string; readonly branch: string },
      WorkerFailed
    >;
    /**
     * Remove a worker's worktree here once its pane is closed, unless it has
     * work that isn't committed and pushed, which only `discard` removes too.
     */
    readonly removeWorktree: (
      directory: string,
      options: { readonly discard?: boolean | undefined },
    ) => Effect.Effect<Pick<StopResult, "worktree" | "note">, WorkerFailed>;
    readonly placement: (
      session: string,
    ) => Effect.Effect<Channel.Placement | null, WorkerFailed>;
    /**
     * Restart the OpenCode service once no session but the caller's own is
     * running a turn, since a restart stops their tools. Polls every
     * `pollSeconds` for up to `timeoutSeconds`; on timeout nothing restarts
     * and the sessions still running are reported.
     */
    readonly restart: (options: {
      readonly session: string | null;
      readonly timeoutSeconds: number;
      readonly pollSeconds: number;
    }) => Effect.Effect<RestartResult, WorkerFailed>;
  }
>()("@upkeep/worker/workers/Workers") {
  /** Workers, through a pane connector and this machine's OpenCode. */
  static readonly layer = Layer.effect(
    Workers,
    Effect.gen(function* () {
      const panes = yield* Panes;
      const headless = yield* Headless;

      const context = yield* Effect.context<
        | FileSystem.FileSystem
        | Path.Path
        | ChildProcessSpawner.ChildProcessSpawner
        | RunLog
        | GitHub
        | Gh
      >();

      /** A headless worker's worktree: checked out on a new branch, mise config trusted. */
      const checkout = Effect.fnUntraced(function* (
        repo: string,
        branch: string,
        id: string,
      ) {
        const base = yield* defaultBranch(repo);
        const own = yield* Worktrees.forAgent("worker", false, id);

        const directory = yield* Worktrees.checkout(
          repo,
          base,
          own.place(repo),
        );

        const options = { cwd: directory, trusted: "" };

        yield* run("git", ["switch", "--quiet", "-c", branch], options);

        // The agent's shell runs in OpenCode's service, which would ask
        // before trusting a new worktree's mise config
        if (yield* usesMise(directory)) yield* run("mise", ["trust"], options);

        return directory;
      });

      /** Where a pane worker's worktree comes from and goes, for its connector to make. */
      const worktree = Effect.fnUntraced(function* (
        repo: string,
        branch: string,
        id: string,
      ) {
        const base = yield* defaultBranch(repo);
        const own = yield* Worktrees.forAgent("worker", false, id);
        const found = yield* Worktrees.prepared(repo, base, own.place(repo));

        return {
          kind: "worktree" as const,
          checkout: found.checkout,
          branch,
          base: `origin/${base}`,
          path: found.directory,
        };
      });

      /** Whether a directory exists here and is absolute. */
      const usable = Effect.fnUntraced(
        function* (directory: string) {
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;

          return path.isAbsolute(directory) && (yield* fs.exists(directory));
        },
        Effect.orElseSucceed(() => false),
      );

      /**
       * Why a worktree must stay, or null when it can go: one Upkeep didn't
       * make for a worker, or with work in it that isn't committed and pushed.
       */
      const mustKeep = Effect.fnUntraced(function* (
        directory: string,
        discard: boolean,
      ) {
        const path = yield* Path.Path;

        if (!path.basename(directory).startsWith(worktreeName))
          return "it isn't one Upkeep made for a worker";

        if (discard) return null;

        const options = { cwd: directory, trusted: "" };

        return yield* Effect.all([
          run("git", ["status", "--porcelain"], options),
          run(
            "git",
            ["log", "--oneline", "HEAD", "--not", "--remotes"],
            options,
          ),
        ]).pipe(
          Effect.map(([status, unpushed]) => keepReason(status, unpushed)),
          Effect.catch((error) =>
            Effect.succeed(
              `Git couldn't say what's in it: ${error instanceof Error ? error.message : String(error)}`,
            ),
          ),
        );
      });

      const start = Effect.fn("Workers.start")(function* (input: StartInput) {
        const inPane = input.pane === true;
        const machine = input.machine ?? null;

        if ((input.repo === undefined) === (input.directory === undefined))
          return yield* new WorkerFailed({
            message:
              "Give one of repo, owner/name to work in a new worktree of it, or directory, an absolute path to work in as it is",
          });

        if (!inPane && input.kind !== "opencode")
          return yield* new WorkerFailed({
            message: `Only OpenCode runs headless; pass pane: true to start ${input.kind} in an hc terminal`,
          });

        // Another machine's Upkeep starts a headless worker there, so this one
        // only ever starts its own
        if (!inPane && machine !== null)
          return yield* new WorkerFailed({
            message: `A headless worker on ${machine} starts through ${machine}'s own Upkeep, not this one`,
          });

        if (
          inPane &&
          (input.model !== undefined || input.variant !== undefined)
        )
          return yield* new WorkerFailed({
            message:
              "model and variant are for headless workers; give a pane agent its own flags in args",
          });

        if (input.variant !== undefined && input.model === undefined)
          return yield* new WorkerFailed({
            message: "variant needs model, as provider/model",
          });

        if (input.branch !== undefined && input.repo === undefined)
          return yield* new WorkerFailed({
            message: "branch is for the new worktree that repo makes",
          });

        if (input.repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(input.repo))
          return yield* new WorkerFailed({
            message: `${input.repo} isn't a repository's owner/name`,
          });

        if (input.repo !== undefined && machine !== null)
          return yield* new WorkerFailed({
            message: `Upkeep doesn't know where ${input.repo} is checked out on ${machine}; give directory, the path of a checkout there`,
          });

        if (
          input.directory !== undefined &&
          (machine === null
            ? !(yield* usable(input.directory))
            : !input.directory.startsWith("/"))
        )
          return yield* new WorkerFailed({
            message: `${input.directory} must be an absolute path to a directory that's there`,
          });

        const id = Worktrees.newId();
        const title = input.title?.trim() || `Upkeep worker ${id}`;
        const branch = input.branch ?? `upkeep/worker-${id}`;

        if (inPane) {
          const place =
            input.repo === undefined
              ? { kind: "directory" as const, directory: input.directory ?? "" }
              : yield* worktree(input.repo, branch, id).pipe(
                  failing(`find ${input.repo}'s checkout`),
                );

          return fromPane(
            yield* panes.start({
              kind: input.kind,
              name: `upkeep-${id}`,
              prompt: input.prompt,
              machine,
              place,
              title,
              args: input.args ?? [],
            }),
          );
        }

        const directory =
          input.repo === undefined
            ? (input.directory ?? "")
            : yield* checkout(input.repo, branch, id).pipe(
                failing(`check out ${input.repo}`),
              );

        return fromHeadless(
          yield* headless.start({
            directory,
            prompt: input.prompt,
            title,
            model:
              input.model === undefined
                ? null
                : {
                    model: input.model,
                    ...(input.variant !== undefined && {
                      variant: input.variant,
                    }),
                  },
          }),
        );
      }, Effect.provideContext(context));

      const get = (target: Target) =>
        "session" in target
          ? Effect.map(headless.get(target.session), fromHeadless)
          : Effect.map(panes.get(paneTarget(target)), fromPane);

      const stop = Effect.fn("Workers.stop")(function* (
        target: Target,
        options?: {
          readonly removeWorktree?: boolean | undefined;
          readonly discard?: boolean | undefined;
          readonly taken?: boolean | undefined;
        },
      ) {
        const remove = options?.removeWorktree === true;
        const discarding = options?.discard === true;
        const taken = options?.taken === true;

        if ("session" in target) {
          const worker = yield* headless.get(target.session);

          if (worker.coordinator)
            return yield* new WorkerFailed({
              message: "That's a coordinator's own session, never a worker",
            });

          if (worker.state !== "gone" && !worker.marked && !taken)
            return yield* new WorkerFailed({
              message: `${target.session} isn't a worker Upkeep started or took on, so it's left alone`,
            });

          const stopped = fromHeadless({ ...worker, state: "gone" });

          yield* headless.stop(target.session);

          const directory = worker.directory;

          const ours =
            directory !== null && directory.includes(`/${worktreeName}`);

          if (!remove || directory === null || !ours)
            return {
              worker: stopped,
              worktree: ours ? ("kept" as const) : ("none" as const),
              note: null,
            };

          const why = yield* mustKeep(directory, discarding);

          if (why === null) yield* Worktrees.discard(directory);

          return {
            worker: stopped,
            worktree: why === null ? ("removed" as const) : ("kept" as const),
            note: why === null ? null : `Kept ${directory}: ${why}`,
          };
        }

        const pane = paneTarget(target);
        const worker = yield* panes.get(pane);
        const stopped = fromPane({ ...worker, state: "gone" });

        if (worker.state === "gone")
          return { worker: stopped, worktree: "none" as const, note: null };

        const why =
          !remove || worker.worktree === null
            ? null
            : pane.machine !== null
              ? "it's on another machine"
              : yield* mustKeep(worker.worktree, discarding);

        const removing = remove && worker.worktree !== null && why === null;

        yield* panes.stop(pane, { removeWorktree: removing, taken });

        return {
          worker: stopped,
          worktree: removing
            ? ("removed" as const)
            : worker.worktree === null
              ? ("none" as const)
              : ("kept" as const),
          note:
            why === null || worker.worktree === null
              ? null
              : `Kept ${worker.worktree}: ${why}`,
        };
      }, Effect.provideContext(context));

      return Workers.of({
        start,
        inspect: Effect.fn("Workers.inspect")(function* (target) {
          const worker = yield* get(target);

          const text =
            worker.state === "gone"
              ? ""
              : "session" in target
                ? yield* headless.read(target.session, readLines)
                : yield* panes.read(paneTarget(target), readLines);

          const directory = worker.directory;

          const ours =
            worker.machine === null &&
            directory !== null &&
            directory.includes(`/${worktreeName}`) &&
            (yield* usable(directory));

          if (!ours || directory === null)
            return {
              worker,
              ours: false,
              text,
              branch: null,
              changes: [],
              commits: [],
              diff: "",
            };

          const options = { cwd: directory, trusted: "" };

          const git = (args: ReadonlyArray<string>) =>
            run("git", args, options).pipe(
              Effect.catch(() => Effect.succeed("")),
            );

          const [branch, changes, unpushed] = yield* Effect.all([
            git(["rev-parse", "--abbrev-ref", "HEAD"]),
            git(["status", "--porcelain"]),
            git(["log", "--format=%h %s", "HEAD", "--not", "--remotes"]),
          ]);

          // Its commits are the ones no remote has, so the diff starts at the parent of the oldest
          const oldest = yield* git([
            "log",
            "--reverse",
            "--format=%H",
            "HEAD",
            "--not",
            "--remotes",
          ]);

          const first = splitLines(oldest)[0];

          const diff = yield* git([
            "diff",
            "--stat",
            first ? `${first}^` : "HEAD",
          ]);

          return {
            worker,
            ours: true,
            text,
            branch: branch.trim() || null,
            changes: splitLines(changes),
            commits: splitLines(unpushed),
            diff: diff.trim(),
          };
        }, Effect.provideContext(context)),
        list: Effect.fn("Workers.list")(function* (input) {
          const machines = [null, ...new Set(input.machines ?? [])];

          const [own, found, taken] = yield* Effect.all(
            [
              headless.list(),
              Effect.forEach(
                machines,
                (machine) =>
                  panes.list(machine).pipe(
                    Effect.map((workers) => ({
                      machine,
                      workers,
                      reason: null,
                    })),
                    Effect.catch((error) =>
                      Effect.succeed({
                        machine,
                        workers: [],
                        reason: error.message,
                      }),
                    ),
                  ),
                { concurrency: "unbounded" },
              ),
              // Sessions and panes taken on are workers too, wherever they started
              Effect.forEach(
                input.taken ?? [],
                (target) =>
                  "session" in target
                    ? headless.get(target.session).pipe(
                        Effect.map((worker) =>
                          worker.state === "gone" || worker.coordinator
                            ? []
                            : [fromHeadless(worker)],
                        ),
                        Effect.orElseSucceed(() => []),
                      )
                    : panes.get(paneTarget(target)).pipe(
                        Effect.map((worker) =>
                          worker.state === "gone" ? [] : [fromPane(worker)],
                        ),
                        Effect.orElseSucceed(() => []),
                      ),
                { concurrency: 4 },
              ),
            ],
            { concurrency: 3 },
          );

          const started = [
            ...own.map(fromHeadless),
            ...found.flatMap(({ workers }) => workers.map(fromPane)),
          ];

          const known = (worker: Worker) =>
            started.some((each) =>
              worker.mode === "headless"
                ? each.session === worker.session
                : each.machine === worker.machine &&
                  (each.pane === worker.pane ||
                    (each.name !== null && each.name === worker.name)),
            );

          return {
            workers: [
              ...started,
              ...taken.flat().filter((worker) => !known(worker)),
            ],
            unreachable: found.flatMap(({ machine, reason }) =>
              reason === null ? [] : [{ machine, reason }],
            ),
          };
        }),
        get,
        read: Effect.fn("Workers.read")(function* (target, options) {
          const lines = options?.lines ?? readLines;
          const worker = yield* get(target);

          if (worker.state === "gone") return { worker, text: "" };

          const text =
            "session" in target
              ? yield* headless.read(target.session, lines)
              : yield* panes.read(paneTarget(target), lines);

          return { worker, text };
        }),
        send: Effect.fn("Workers.send")(function* (target, text) {
          const worker = yield* get(target);

          if (worker.state === "gone")
            return yield* new WorkerFailed({
              message: "That worker is gone; start a new one",
            });

          if ("session" in target) yield* headless.send(target.session, text);
          else yield* panes.send(paneTarget(target), text);

          return yield* get(target);
        }),
        focus: Effect.fn("Workers.focus")(function* (target, about) {
          if ("session" in target && target.machine != null)
            return fromPane(
              yield* panes.attach({
                session: target.session,
                directory: about?.directory ?? homedir(),
                title: about?.title ?? target.session,
                machine: target.machine,
              }),
            );

          if ("session" in target) {
            const worker = yield* headless.get(target.session);

            if (worker.state === "gone")
              return yield* new WorkerFailed({
                message: `Session ${target.session} isn't here`,
              });

            return fromPane(
              yield* panes.attach({
                session: target.session,
                directory: worker.directory ?? homedir(),
                title: worker.title ?? target.session,
                machine: null,
              }),
            );
          }

          yield* panes.focus(paneTarget(target));

          return yield* get(target);
        }),
        stop,
        worktree: Effect.fn("Workers.worktree")(function* (input) {
          if (!/^[\w.-]+\/[\w.-]+$/.test(input.repo))
            return yield* new WorkerFailed({
              message: `${input.repo} isn't a repository's owner/name`,
            });

          const id = Worktrees.newId();
          const branch = input.branch ?? `upkeep/worker-${id}`;

          const directory = yield* checkout(input.repo, branch, id).pipe(
            failing(`check out ${input.repo}`),
          );

          return { directory, branch };
        }, Effect.provideContext(context)),
        removeWorktree: Effect.fn("Workers.removeWorktree")(function* (
          directory,
          options,
        ) {
          const why = yield* mustKeep(directory, options.discard === true);

          if (why === null) yield* Worktrees.discard(directory);

          return {
            worktree: why === null ? ("removed" as const) : ("kept" as const),
            note: why === null ? null : `Kept ${directory}: ${why}`,
          };
        }, Effect.provideContext(context)),
        placement: headless.placement,
        restart: (options) => restartWhenIdle(headless, options),
      });
    }),
  ).pipe(Layer.provide(Headless.layer));
}
