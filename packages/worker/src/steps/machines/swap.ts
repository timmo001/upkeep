/**
 * The first-party stage's catch-up with a swapped build: when this machine runs
 * a branch build that `live:swap` put live (`swap.json`, and drop-ins pointing
 * its units at it), and the package the stage just left installed contains
 * the swapped commit, the drop-ins go and the units restart on the package.
 * A package older than the swap, or one git can't place, leaves the swap alone.
 * The swap is evaluated first (a fetch and a merge-base), then handed back
 * under the swap lock `live:swap` and `live:rollback` share, taken without
 * waiting and only if the state is still the swap that was evaluated, and
 * only that swap's binaries are removed.
 * The server restarts first and the worker is drained (a SIGHUP) after, so the
 * run that is doing this finishes and reports before the worker restarts.
 *
 * Every first-party run also brings the live checkout OpenCode loads the
 * plugin from to the installed package's commit (a fast-forward, only when it
 * is clean, on `main` and the commit is on `origin/main`) and rebuilds the
 * plugin part, swapped build or not.
 */
import {
  buildOf,
  catchUpOf,
  CatchUp,
  containmentOf,
  decodeState,
  keepFolders,
  pluginNote,
  PluginSync,
  pluginSyncOf,
  sameSwap,
  swapPaths,
  unitNames,
  units,
  type SwapState,
} from "@upkeep/api/swap";
import { takeSwapLock } from "@upkeep/api/swap-lock";
import { Effect, FileSystem, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { gitEnv } from "../../checkouts/Git.ts";
import { inRunGroup } from "../../checkouts/runGroup.ts";

/** What the catch-up runs, so a test can stand in for systemd and the package. */
export interface Commands {
  readonly home: string;
  /** The checkout OpenCode loads the plugin from. */
  readonly checkout: string;
  readonly systemctl: readonly [string, ...Array<string>];
  readonly git: string;
  readonly mise: readonly [string, ...Array<string>];
  readonly packageBinary: string;
}

export const commandsFor = (home: string): Commands => ({
  home,
  checkout: `${home}/repos/upkeep`,
  systemctl: ["systemctl", "--user"],
  git: "git",
  mise: ["mise"],
  packageBinary: "/usr/bin/upkeep",
});

export interface Handed {
  readonly verdict: CatchUp;
  /** What to log for the coordinator when the package took over. */
  readonly note?: string;
}

/** No swap on this machine: nothing to hand back. */
export const untouched: Handed = { verdict: CatchUp.cases.NoSwap.make({}) };

const exec = Effect.fnUntraced(function* (
  argv: readonly [string, ...Array<string>],
  cwd?: string,
  /** A repository's build, which a run keeps in a group of its own. */
  build = false,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const [head, ...rest] = argv;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const options = {
        stdin: "ignore",
        cwd: cwd ?? process.cwd(),
        extendEnv: true,
        env: {
          ...gitEnv(),
          GIT_TERMINAL_PROMPT: "0",
          NO_COLOR: "1",
        },
      } satisfies ChildProcess.CommandOptions;

      const spawned = build
        ? yield* inRunGroup(head, rest, options)
        : { command: head, args: rest };

      const handle = yield* spawner.spawn(
        ChildProcess.make(spawned.command, spawned.args, options),
      );

      const [stdout, , code] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.runDrain),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );

      return { stdout, code: Number(code) };
    }),
  ).pipe(
    // A command that can't start is no answer, not a crash
    Effect.orElseSucceed(() => ({ stdout: "", code: 127 })),
  );
});

const readState = Effect.fnUntraced(function* (state: string) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(state).pipe(Effect.orElseSucceed(() => false))))
    return undefined;

  return yield* fs.readFileString(state).pipe(
    Effect.flatMap((text) => Effect.try(() => decodeState(text))),
    Effect.orElseSucceed((): SwapState | undefined => undefined),
  );
});

/** The drop-ins that point the units at the swapped binary. */
const removeDropIns = Effect.fnUntraced(function* (commands: Commands) {
  const fs = yield* FileSystem.FileSystem;
  const paths = swapPaths(commands.home);

  for (const unit of unitNames)
    yield* fs.remove(paths.dropIn(unit), { force: true });
});

/** The evaluated swap's binaries, and its state, once nothing runs from them. */
const removeSwap = Effect.fnUntraced(function* (
  commands: Commands,
  state: SwapState,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = swapPaths(commands.home);

  yield* fs.remove(paths.state, { force: true });

  for (const folder of keepFolders(state))
    if (folder !== "" && !folder.includes("/") && folder !== "..")
      yield* fs.remove(`${paths.dir}/${folder}`, {
        recursive: true,
        force: true,
      });
});

/** What a first-party run did about the plugin: a `note` to log, `notable` when the checkout moved. */
export interface PluginOutcome {
  readonly note?: string;
  readonly notable: boolean;
}

/**
 * Brings the live checkout, which OpenCode loads the plugin from, to the
 * installed package's commit and rebuilds the plugin part when it moved. A
 * checkout that isn't there, is already current, is dirty, is off `main`, isn't
 * behind the package or whose commit isn't on `origin/main` is left as it is; only a move or a failure is
 * worth a note. It never fails the stage. Sessions load the plugin on their
 * next reload or service restart, which this doesn't do.
 */
export const keepPluginCurrent = Effect.fn("machine-stages.keepPluginCurrent")(
  function* (commands: Commands) {
    const fs = yield* FileSystem.FileSystem;
    const checkout = commands.checkout;

    if (
      !(yield* fs
        .exists(`${checkout}/.git`)
        .pipe(Effect.orElseSucceed(() => false)))
    )
      return { notable: false } satisfies PluginOutcome;

    const installed = buildOf(
      (yield* exec([commands.packageBinary, "--version"])).stdout,
    )?.commit;

    if (installed === undefined)
      return { notable: false } satisfies PluginOutcome;

    const git = (...args: ReadonlyArray<string>) =>
      exec([commands.git, "-C", checkout, ...args]);

    // The package's commit is on the remote; the checkout may not have it yet
    yield* git("fetch", "--quiet", "origin");

    const head = (yield* git("rev-parse", "HEAD")).stdout.trim();

    const sync = pluginSyncOf(
      {
        branch: (yield* git("branch", "--show-current")).stdout.trim(),
        dirty: (yield* git("status", "--porcelain")).stdout.trim() !== "",
        head,
      },
      installed,
      (yield* git("merge-base", "--is-ancestor", head, installed)).code,
      (yield* git("merge-base", "--is-ancestor", installed, "origin/main"))
        .code,
    );

    if (PluginSync.guards.Current(sync))
      return { notable: false } satisfies PluginOutcome;

    if (PluginSync.guards.Leave(sync))
      return {
        note: pluginNote(checkout, sync, ""),
        notable: false,
      } satisfies PluginOutcome;

    const merged = yield* git("merge", "--ff-only", "--quiet", installed);

    if (merged.code !== 0)
      return {
        note: `Live checkout ${checkout} couldn't be fast-forwarded, so the plugin isn't updated`,
        notable: false,
      } satisfies PluginOutcome;

    const [program, ...args] = commands.mise;

    const built = yield* exec(
      [program, ...args, "run", "build:opencode"],
      checkout,
      true,
    );

    return {
      note: pluginNote(
        checkout,
        sync,
        built.code === 0
          ? "the plugin part was rebuilt"
          : "the plugin build failed, run `mise run build:opencode` there",
      ),
      notable: true,
    } satisfies PluginOutcome;
  },
);

/**
 * Hands the machine back to the package when it contains the swapped commit.
 * Fails with a message when the hand-back started and a command didn't work,
 * so the run fails and is tried again; the swap is only removed first, and
 * the units restart after, so a retry finishes it.
 */
export const catchUp = Effect.fn("machine-stages.catchUp")(function* (
  commands: Commands,
  /** The machine this runs on, as its worker is named, for the note. */
  machine: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = swapPaths(commands.home);
  const state = yield* readState(paths.state);

  if (state === undefined) return untouched;

  const version = yield* exec([commands.packageBinary, "--version"]);
  const installed = buildOf(version.stdout)?.commit;

  // The package's commit is on the remote; the checkout may not have it yet
  yield* exec([
    commands.git,
    `--git-dir=${state.gitDir}`,
    "fetch",
    "--quiet",
    "origin",
  ]);

  const gitDir = `--git-dir=${state.gitDir}`;

  const ancestor =
    installed === undefined
      ? undefined
      : (yield* exec([
          commands.git,
          gitDir,
          "merge-base",
          "--is-ancestor",
          state.commit,
          installed,
        ])).code;

  // A rebased swap isn't an ancestor: its commits may still be in the package
  const cherry =
    installed === undefined || ancestor === 0
      ? undefined
      : yield* exec([commands.git, gitDir, "cherry", installed, state.commit]);

  const verdict = catchUpOf(
    state,
    installed,
    containmentOf(ancestor, cherry?.code === 0 ? cherry.stdout : undefined),
  );

  if (!CatchUp.guards.TakeOver(verdict)) return { verdict } satisfies Handed;

  // Evaluating took a fetch, and a swap or rollback may have replaced the
  // state since: the lock is taken without waiting (a holder is mid-change,
  // and a swap restarts this worker, which would wait on us), and the state is
  // read again inside it, so only the swap that was evaluated is handed back
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const release = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => takeSwapLock(paths.lock, 0),
          catch: (error) =>
            error instanceof Error ? error : new Error(String(error)),
        }),
        (held) => (held === undefined ? Effect.void : Effect.promise(held)),
      );

      if (release === undefined)
        return {
          verdict: CatchUp.cases.Keep.make({
            why: `a swap, rollback or hand-back holds the swap lock, so ${state.version} stays for now`,
          }),
        } satisfies Handed;

      if (!sameSwap(yield* readState(paths.state), state))
        return {
          verdict: CatchUp.cases.Keep.make({
            why: `the swap changed while ${state.version} was being checked, so the next run decides again`,
          }),
        } satisfies Handed;

      yield* removeDropIns(commands);

      const [head, ...rest] = commands.systemctl;

      const systemctl = (...args: ReadonlyArray<string>) =>
        exec([head, ...rest, ...args]).pipe(
          Effect.flatMap((ran) =>
            ran.code === 0
              ? Effect.void
              : Effect.fail(`systemctl ${args.join(" ")} exited ${ran.code}`),
          ),
        );

      yield* systemctl("daemon-reload");
      yield* systemctl("restart", units.server.name);
      yield* systemctl("reload", units.worker.name);

      // Only now, so a failure above leaves the state for the retry to finish from
      yield* removeSwap(commands, state);

      const note = `${machine}'s swapped build ${state.version} was replaced by the package ${version.stdout.trim().replace(/^upkeep v?/, "")}, which contains commit ${state.commit.slice(0, 7)}`;

      yield* fs
        .writeFileString(
          paths.log,
          `${JSON.stringify({ at: new Date().toISOString(), event: "catch-up", from: state.version, to: installed })}\n`,
          { flag: "a" },
        )
        .pipe(Effect.ignore);

      return { verdict, note } satisfies Handed;
    }),
  );
});
