/**
 * What a step runs for a repository gets a group of its own in the agents'
 * slice, out of the worker's service: the agents' limits hold it, and stopping
 * it ends everything it started, as the end of its run does. Where no group can
 * be made, or outside a run, it's spawned as it is.
 */
import type { RunId } from "@upkeep/api/ids";
import { Duration, Effect, Exit, FileSystem, Option, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { CurrentRun } from "../runtime/Steps.ts";
import { unitOf } from "../runtime/Stopping.ts";

const slice = "app-agents.slice";

// Said once, as every command after would say the same
let told = false;

/** A command's exit code, `-1` when it can't start or takes over ten seconds. */
const quietly = (
  command: string,
  args: ReadonlyArray<string>,
  options: ChildProcess.CommandOptions,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, { ...options, stdin: "ignore" }),
      );

      const [, , code] = yield* Effect.all(
        [
          Stream.runDrain(handle.stdout),
          Stream.runDrain(handle.stderr),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );

      return Number(code);
    }),
  ).pipe(
    Effect.timeout(Duration.seconds(10)),
    Effect.orElseSucceed(() => -1),
  );

/** What ends the groups of each run that has made one. */
const made = new Map<RunId, Effect.Effect<void>>();

/**
 * Ends what a run's commands left running. Only once the run itself ends, as a
 * later step may use what an earlier one started.
 */
export const endRunGroups = (run: RunId) =>
  Effect.suspend(() => {
    const end = made.get(run) ?? Effect.void;

    made.delete(run);

    return end;
  });

/**
 * What to spawn for `command`. The scope it's called in ends the whole group
 * when it closes on anything but success, so call it before the spawn.
 */
export const inRunGroup = Effect.fnUntraced(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: ChildProcess.CommandOptions & {
    readonly env?: Readonly<Record<string, string>>;
  },
) {
  const asIs = { command, args };
  const current = yield* Effect.serviceOption(CurrentRun);

  // One that can't be found is left to fail as it does by itself
  if (
    Option.isNone(current) ||
    Bun.which(command, {
      ...(options.cwd !== undefined && { cwd: options.cwd }),
      PATH: options.env?.["PATH"] ?? process.env["PATH"] ?? "",
    }) === null
  )
    return asIs;

  const fs = yield* FileSystem.FileSystem;
  const { id } = current.value.run;

  const cgroup = yield* fs
    .readFileString("/proc/self/cgroup")
    .pipe(Effect.orElseSucceed(() => ""));

  // The group ends with the worker's own service, as it would inside it
  const service = /\/user@\d+\.service\//.test(cgroup)
    ? unitOf(cgroup)
    : undefined;

  const flags = [
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    "--expand-environment=no",
    `--slice=${slice}`,
    `--description=Upkeep run ${id}`,
    "--property=TimeoutStopSec=2",
    ...(service === undefined ? [] : [`--property=BindsTo=${service}`]),
  ];

  // Asked with the command's own environment, which is what finds the user's
  // systemd, but from `/`: a sweep of the command's folder would end the question
  const refused = yield* quietly("systemd-run", [...flags, "true"], {
    ...options,
    cwd: "/",
  });

  if (refused !== 0) {
    if (!told) {
      told = true;
      yield* Effect.logWarning(
        `No group could be made in ${slice}, so runs' commands stay in the worker's own`,
      );
    }

    return asIs;
  }

  const unit = `upkeep-run-${id}-${crypto.randomUUID().slice(0, 8)}.scope`;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  made.set(
    id,
    quietly(
      "systemctl",
      ["--user", "stop", `upkeep-run-${id}-*.scope`],
      {},
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.asVoid,
    ),
  );

  // Also what left the command's process group, which signals don't reach
  yield* Effect.addFinalizer((exit) =>
    Exit.isSuccess(exit)
      ? Effect.void
      : Effect.asVoid(quietly("systemctl", ["--user", "stop", unit], {})),
  );

  return {
    command: "systemd-run",
    args: [...flags, `--unit=${unit}`, "--", command, ...args],
  };
});
