/**
 * The `flock` queues under this machine's OpenCode service, read from /proc,
 * so a check-in can tell a worker waiting its turn on a shared lock (such as
 * the browser Tear lock) from one that's stuck. A `flock` with a child holds
 * the lock, and has held it since that child started, not since its own wait
 * began; the rest wait, in the order they started. Only a holder can be
 * stuck: past the `timeout` in its own command, or using no CPU at all.
 */
import { Effect, FileSystem, Option } from "effect";
import type { CheckInVerdict } from "./Watch";

/** A process under OpenCode's shells, as /proc has it. */
interface Proc {
  readonly pid: number;
  readonly name: string;
  readonly parent: number;
  /** When it started, in milliseconds since the epoch. */
  readonly startedAt: number;
  /** CPU time used so far, in clock ticks. */
  readonly cpu: number;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | null;
}

/** A command holding a lock, or waiting for one. */
export interface LockTaker {
  /** The folder its shell runs in, which tells whose it is. */
  readonly folder: string | null;
  /** For a holder, when its command started; for a waiter, when it started waiting. */
  readonly since: number;
  /** For a holder: the `timeout` its command runs under, if it has one. */
  readonly boundMillis: number | null;
  /** For a holder: whether its command used any CPU over the sample. */
  readonly busy: boolean;
}

/** One lock file's queue. */
export interface LockQueue {
  readonly path: string;
  readonly holder: LockTaker | null;
  /** In the order they started waiting. */
  readonly waiters: ReadonlyArray<LockTaker>;
}

/** Linux's clock ticks per second, which /proc's times are counted in. */
const ticksPerSecond = 100;

/** `4m`, `90s`, `1h` or a number of seconds, as `timeout` takes them, in milliseconds. */
export const durationMillis = (text: string): number | null => {
  const found = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(text);

  if (found === null) return null;

  const unit = { "": 1, s: 1, m: 60, h: 3600, d: 86_400 }[found[2] ?? ""] ?? 1;

  return Number(found[1]) * unit * 1000;
};

/** The duration `timeout` was given in a command line, if it runs under one. */
export const timeoutOf = (args: ReadonlyArray<string>): number | null => {
  const at = args.findIndex(
    (arg) => arg === "timeout" || arg.endsWith("/timeout"),
  );

  // Skip timeout's own options, such as -s KILL or --preserve-status
  const rest = at === -1 ? [] : args.slice(at + 1);
  const duration = rest.find((arg) => durationMillis(arg) !== null);

  return duration === undefined ? null : durationMillis(duration);
};

/** The lock file a `flock` command line locks: its first argument that isn't an option. */
export const lockPathOf = (args: ReadonlyArray<string>): string | null => {
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index] ?? "";

    if (
      arg === "-w" ||
      arg === "--timeout" ||
      arg === "-E" ||
      arg === "--conflict-exit-code"
    ) {
      index += 1;
      continue;
    }

    if (!arg.startsWith("-")) return arg;
  }

  return null;
};

/** Whether `folder` is `directory` or inside it. */
const within = (folder: string | null, directory: string) =>
  folder !== null &&
  (folder === directory || folder.startsWith(`${directory}/`));

const minutes = (millis: number) => Math.max(0, Math.round(millis / 60_000));

/**
 * What a check-in makes of a session from the lock queues: a waiter is
 * waiting, never stuck, with its place in the queue; a holder is stuck only
 * past its own `timeout` or using no CPU. None when it's in no queue, for the
 * check-in to judge as usual.
 */
export const lockVerdict = (
  queues: ReadonlyArray<LockQueue>,
  directory: string,
  now: number,
): CheckInVerdict | null => {
  for (const queue of queues) {
    const name = queue.path.split("/").at(-1) ?? queue.path;

    if (queue.holder !== null && within(queue.holder.folder, directory)) {
      const held = now - queue.holder.since;
      const bound = queue.holder.boundMillis;

      if (bound !== null && held > bound)
        return {
          stuck: true,
          status: `Holding ${name} for ${minutes(held)} min, past its own ${minutes(bound)} min timeout, with ${queue.waiters.length} waiting`,
        };

      if (!queue.holder.busy)
        return {
          stuck: true,
          status: `Holding ${name} for ${minutes(held)} min without using any CPU, with ${queue.waiters.length} waiting`,
        };

      return {
        stuck: false,
        status: `Running under ${name} for ${minutes(held)} min${bound === null ? "" : ` of its ${minutes(bound)} min timeout`}`,
      };
    }

    const place = queue.waiters.findIndex((waiter) =>
      within(waiter.folder, directory),
    );

    if (place !== -1)
      return {
        stuck: false,
        status: `Waiting for ${name}: ${place + 1} of ${queue.waiters.length} in the queue${queue.holder === null ? "" : `, behind a run that has held it for ${minutes(now - queue.holder.since)} min`}`,
      };
  }

  return null;
};

/** Every process under OpenCode's shells (its `opencode-pty` child), from /proc. */
const shellProcesses = (servicePid: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const bootSeconds = yield* fs.readFileString("/proc/stat").pipe(
      Effect.map((stat) => Number(/^btime (\d+)$/m.exec(stat)?.[1] ?? 0)),
      Effect.orElseSucceed(() => 0),
    );

    const pids = (yield* fs
      .readDirectory("/proc")
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).filter(
      (name) => /^\d+$/.test(name),
    );

    const stats = (yield* Effect.forEach(
      pids,
      (pid) =>
        fs.readFileString(`/proc/${pid}/stat`).pipe(
          Effect.map((stat) => {
            const name = stat.slice(
              stat.indexOf("(") + 1,
              stat.lastIndexOf(")"),
            );

            // Fields after the name: state ppid … utime(12) stime(13) … starttime(20)
            const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");

            return Option.some({
              pid: Number(pid),
              name,
              parent: Number(fields[1]),
              startedAt:
                (bootSeconds + Number(fields[19]) / ticksPerSecond) * 1000,
              cpu: Number(fields[11]) + Number(fields[12]),
            });
          }),
          Effect.orElseSucceed(() => Option.none()),
        ),
      { concurrency: 16 },
    )).flatMap((stat) => (Option.isSome(stat) ? [stat.value] : []));

    const children = new Map<number, Array<number>>();

    for (const stat of stats)
      children.set(stat.parent, [
        ...(children.get(stat.parent) ?? []),
        stat.pid,
      ]);

    const under = new Set<number>();

    const queue = stats
      .filter(
        (stat) => stat.parent === servicePid && stat.name === "opencode-pty",
      )
      .flatMap((pty) => children.get(pty.pid) ?? []);

    while (queue.length > 0) {
      const next = queue.shift();

      if (next === undefined || under.has(next)) continue;

      under.add(next);
      queue.push(...(children.get(next) ?? []));
    }

    const procs = yield* Effect.forEach(
      stats.filter((stat) => under.has(stat.pid)),
      (stat): Effect.Effect<Proc> =>
        Effect.all([
          fs.readFileString(`/proc/${stat.pid}/cmdline`).pipe(
            Effect.map((line) => line.split("\0").filter((arg) => arg !== "")),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          ),
          fs
            .readLink(`/proc/${stat.pid}/cwd`)
            .pipe(Effect.orElseSucceed((): string | null => null)),
        ]).pipe(Effect.map(([args, cwd]) => ({ ...stat, args, cwd }))),
      { concurrency: 16 },
    );

    return { procs, children };
  });

/** A process's CPU ticks with all its descendants'. */
const treeCpu = (
  procs: ReadonlyMap<number, Proc>,
  children: ReadonlyMap<number, ReadonlyArray<number>>,
  pid: number,
): number =>
  (procs.get(pid)?.cpu ?? 0) +
  (children.get(pid) ?? []).reduce(
    (total, child) => total + treeCpu(procs, children, child),
    0,
  );

/**
 * The `flock` queues under OpenCode's service (process `servicePid`), with
 * whether each holder used CPU over `sampleMillis`. None where /proc can't be
 * read.
 */
export const readLocks = (servicePid: number, sampleMillis = 2000) =>
  Effect.gen(function* () {
    const first = yield* shellProcesses(servicePid);

    const flocks = first.procs.filter(
      (proc) => proc.name === "flock" && lockPathOf(proc.args) !== null,
    );

    if (flocks.length === 0) return [];

    // A second read tells whether each holder's command is doing anything
    yield* Effect.sleep(sampleMillis);

    const second = yield* shellProcesses(servicePid);
    const before = new Map(first.procs.map((proc) => [proc.pid, proc]));
    const after = new Map(second.procs.map((proc) => [proc.pid, proc]));
    const byPath = new Map<string, Array<Proc>>();

    for (const flock of flocks) {
      const path = lockPathOf(flock.args) ?? "";

      byPath.set(path, [...(byPath.get(path) ?? []), flock]);
    }

    return [...byPath].map(([path, takers]): LockQueue => {
      const holding = takers.find(
        (flock) => (first.children.get(flock.pid) ?? []).length > 0,
      );

      const child =
        holding === undefined
          ? undefined
          : before.get(first.children.get(holding.pid)?.[0] ?? -1);

      return {
        path,
        holder:
          holding === undefined || child === undefined
            ? null
            : {
                folder: holding.cwd,
                since: child.startedAt,
                // The command's own timeout, or one the whole flock runs under
                boundMillis:
                  timeoutOf(child.args) ??
                  timeoutOf(before.get(holding.parent)?.args ?? []),
                busy:
                  treeCpu(after, second.children, child.pid) >
                  treeCpu(before, first.children, child.pid),
              },
        waiters: takers
          .filter((flock) => flock !== holding)
          .toSorted((a, b) => a.startedAt - b.startedAt)
          .map((flock) => ({
            folder: flock.cwd,
            since: flock.startedAt,
            boundMillis: null,
            busy: false,
          })),
      };
    });
  });
