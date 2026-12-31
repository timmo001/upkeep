/**
 * Why the worker is being stopped, for the hello it sends on the way out. A
 * SIGTERM comes from systemd for any of a service stop, a restart, or the
 * machine shutting down or rebooting, and the signal doesn't say which. What
 * does, without root: the system manager's job list names the target a
 * shutdown or reboot is running (`systemctl list-jobs`, readable by anyone),
 * `is-system-running` says `stopping` once one has begun, and the user
 * manager's job list holds the stop or restart job for this very unit
 * (`systemctl --user list-jobs`). None of it is certain, so each answer is
 * left out rather than guessed, and what's left out reads as a restart.
 */
import type { Stopping } from "@upkeep/api/machines/Schema";
import {
  Clock,
  Config,
  Duration,
  Effect,
  FileSystem,
  Option,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** What was read from systemd, each left out when it couldn't be. */
export interface Probe {
  /** `systemctl list-jobs --no-legend` of the system manager. */
  readonly systemJobs?: string | undefined;
  /** `systemctl is-system-running`. */
  readonly systemState?: string | undefined;
  /** `systemctl --user list-jobs --no-legend` of the user manager. */
  readonly userJobs?: string | undefined;
  /** The service this worker runs as, when it runs as one. */
  readonly unit?: string | undefined;
}

const rebooting: ReadonlyArray<string> = [
  "reboot.target",
  "kexec.target",
  "soft-reboot.target",
  "systemd-reboot.service",
  "systemd-kexec.service",
  "systemd-soft-reboot.service",
];

const shuttingDown: ReadonlyArray<string> = [
  "poweroff.target",
  "halt.target",
  "shutdown.target",
  "systemd-poweroff.service",
  "systemd-halt.service",
];

/** The jobs a `list-jobs --no-legend` names: its lines are the job's id, unit, type and state. */
export const jobsOf = (text: string | undefined) =>
  (text ?? "").split("\n").flatMap((line) => {
    const [id, unit, type] = line.trim().split(/\s+/);

    return id !== undefined && /^\d+$/.test(id) && unit && type
      ? [{ unit, type }]
      : [];
  });

/** The service a worker's control group names, from `/proc/self/cgroup`: the leaf of the path when it is a `.service`. */
export const unitOf = (cgroup: string) => {
  const line = cgroup.split("\n").findLast((each) => each.startsWith("0::"));
  const leaf = line?.slice(3).split("/").at(-1);

  return leaf !== undefined && /^.+\.service$/.test(leaf) ? leaf : undefined;
};

/** Why the worker is stopping, from what systemd says; undefined when it can't tell. */
export const stoppingFor = (probe: Probe): Stopping | undefined => {
  const started = new Set(
    jobsOf(probe.systemJobs).flatMap((job) =>
      job.type === "start" ? [job.unit] : [],
    ),
  );

  if (rebooting.some((unit) => started.has(unit))) return "rebooting";

  if (
    shuttingDown.some((unit) => started.has(unit)) ||
    probe.systemState?.trim() === "stopping"
  )
    return "shutting-down";

  const own = jobsOf(probe.userJobs).find((job) => job.unit === probe.unit);

  if (own === undefined) return undefined;

  if (own.type.includes("restart")) return "restarting";

  return own.type === "stop" ? "stopped" : undefined;
};

/** What a command prints within a second, or nothing when it won't run or hangs; its exit code doesn't matter, as `is-system-running` exits 1 when it isn't. */
const printed = (command: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, { stdin: "ignore" }),
      );

      const [stdout] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.runDrain),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );

      return stdout;
    }),
  ).pipe(
    Effect.timeoutOption(Duration.seconds(1)),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

/**
 * The line what stops the worker may write first, saying what the stop is for,
 * in `upkeep/stopping` under the runtime folder. Reading it deletes it, so it
 * labels one stop only; one older than a minute is left over from an earlier
 * one. Any program of the user's can write it, so nothing about it may hold up
 * or fail the stop.
 */
export const takePausedFor = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  const runtime = yield* Config.String("XDG_RUNTIME_DIR").pipe(
    Config.withDefault(""),
  );

  if (runtime === "") return undefined;

  const file = `${runtime}/upkeep/stopping`;

  const read = Effect.gen(function* () {
    const info = yield* fs.stat(file);

    // A pipe would never finish reading
    if (info.type !== "File") return undefined;

    const age =
      (yield* Clock.currentTimeMillis) -
      Option.getOrThrow(info.mtime).getTime();

    return age > 60_000 ? undefined : yield* fs.readFileString(file);
  }).pipe(Effect.catchCause(() => Effect.undefined));

  const text = yield* read;

  yield* fs.remove(file).pipe(Effect.ignore);

  const line = (text?.split("\n")[0] ?? "").replace(/\p{Cc}/gu, "").trim();

  return Array.from(line).slice(0, 80).join("").trimEnd() || undefined;
}).pipe(
  Effect.timeoutOption(Duration.seconds(1)),
  Effect.map(Option.getOrUndefined),
  Effect.orElseSucceed(() => undefined),
);

/** Why this worker is being stopped, asked of systemd now; undefined when it can't tell. */
export const stopping = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  const [systemJobs, systemState, userJobs, cgroup] = yield* Effect.all(
    [
      printed("systemctl", ["list-jobs", "--no-legend", "--no-pager"]),
      printed("systemctl", ["is-system-running"]),
      printed("systemctl", [
        "--user",
        "list-jobs",
        "--no-legend",
        "--no-pager",
      ]),
      fs
        .readFileString("/proc/self/cgroup")
        .pipe(Effect.orElseSucceed(() => undefined)),
    ],
    { concurrency: "unbounded" },
  );

  return stoppingFor({
    systemJobs,
    systemState,
    userJobs,
    unit: cgroup === undefined ? undefined : unitOf(cgroup),
  });
});
