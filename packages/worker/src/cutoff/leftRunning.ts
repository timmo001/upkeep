/**
 * The groups agents' commands run in, and what an ended agent leaves running in
 * them: ending it stops its turn, not what it started in the background. Always
 * a whole group, never one process, and never a process's environment, which
 * holds secrets. A machine without these groups has none, and nothing is said.
 */
import type { SessionId } from "@upkeep/api/ids";
import type { LeftRunning } from "@upkeep/api/sessions/Schema";
import type { OpenCode } from "@upkeep/opencode-client/Client";
import { DateTime, Effect, FileSystem } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { type Command, running } from "./commands.ts";
import { treeOf } from "./whose.ts";

export interface Group {
  readonly unit: string;
  /** Its control group's directory. */
  readonly directory: string;
  readonly description: string;
  /** When it started, in milliseconds. */
  readonly since: number | undefined;
  readonly pids: ReadonlyArray<number>;
  /** In bytes. */
  readonly memory: number | undefined;
}

/** What the shell wrapper names a command's group: its process, then when in nanoseconds. */
const wrapped = /^agent-command-(\d+)-(\d{13,})\.scope$/;

/** The command of OpenCode's a group started as: the same process, at the same time. */
const commandOf = (unit: string, commands: ReadonlyArray<Command>) => {
  const [, pid, nanos] = wrapped.exec(unit) ?? [];

  if (pid === undefined || nanos === undefined) return undefined;

  return commands.find(
    (command) =>
      command.pid === Number(pid) &&
      command.started !== undefined &&
      // A process number is used again in time
      Math.abs(command.started - Number(nanos) / 1e6) < 60_000,
  );
};

/** Whose a group is: the session its description names, or else, where it names none, the command of OpenCode's it started as. */
export const ownerOf = (
  group: Pick<Group, "unit" | "description">,
  commands: ReadonlyArray<Command>,
):
  | { readonly session: string; readonly command: Command | undefined }
  | undefined => {
  const named = group.description.match(/\bses_[0-9A-Za-z]+/g) ?? [];
  const command = commandOf(group.unit, commands);

  if (named.length > 1) return undefined;

  const session = named[0] ?? command?.session;

  return session === undefined ? undefined : { session, command };
};

/** Where this user's agents' groups are, from the worker's own `/proc/self/cgroup`. */
export const sliceOf = (cgroup: string) => {
  const user = /^0::(.*\/user@\d+\.service)\//m.exec(cgroup)?.[1];

  return user === undefined
    ? undefined
    : `/sys/fs/cgroup${user}/app.slice/app-agents.slice`;
};

export const slice = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  return sliceOf(yield* fs.readFileString("/proc/self/cgroup"));
}).pipe(Effect.orElseSucceed(() => undefined));

/** What `systemctl show` prints of each unit, by its `Id`. */
const shown = (units: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const printed = yield* spawner.string(
      ChildProcess.make("systemctl", [
        "--user",
        "show",
        "--timestamp=unix",
        "--property=Id,Description,ActiveEnterTimestamp",
        ...units,
      ]),
    );

    return new Map(
      printed.split("\n\n").map((block) => {
        const fields = new Map(
          block.split("\n").map((line) => {
            const at = line.indexOf("=");

            return [line.slice(0, at), line.slice(at + 1)] as const;
          }),
        );

        return [fields.get("Id") ?? "", fields] as const;
      }),
    );
  });

const groupAt = (
  directory: string,
  unit: string,
  fields: ReadonlyMap<string, string>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    // A group may hold groups of its own
    const files = yield* fs.readDirectory(directory, { recursive: true });
    const pids: Array<number> = [];

    for (const file of files) {
      if (file !== "cgroup.procs" && !file.endsWith("/cgroup.procs")) continue;

      const listed = yield* fs.readFileString(`${directory}/${file}`);

      pids.push(...listed.split("\n").filter(Boolean).map(Number));
    }

    const memory = yield* fs.readFileString(`${directory}/memory.current`).pipe(
      Effect.map(Number),
      Effect.orElseSucceed(() => undefined),
    );

    const nanos = wrapped.exec(unit)?.[2];
    const entered = Number(fields.get("ActiveEnterTimestamp")?.slice(1));

    return {
      unit,
      directory,
      description: fields.get("Description") ?? "",
      since:
        nanos === undefined
          ? entered > 0
            ? entered * 1000
            : undefined
          : Math.round(Number(nanos) / 1e6),
      pids: pids.toSorted((a, b) => a - b),
      memory,
    } satisfies Group;
  });

/** The groups in a slice that still have processes: commands' scopes, and the jobs started in the background. */
export const groups = (at: string | undefined) =>
  Effect.gen(function* () {
    if (at === undefined) return [];

    const fs = yield* FileSystem.FileSystem;

    const units = (yield* fs
      .readDirectory(at)
      .pipe(Effect.orElseSucceed(() => []))).filter(
      (name) => name.endsWith(".scope") || name.endsWith(".service"),
    );

    if (units.length === 0) return [];

    const properties = yield* shown(units);

    const found = yield* Effect.forEach(units, (unit) => {
      const fields = properties.get(unit);

      // A service is only a job's: the rest are the user's own
      if (
        fields === undefined ||
        (unit.endsWith(".service") &&
          fields.get("Description")?.startsWith("Code Mode job ") !== true)
      )
        return Effect.succeed(undefined);

      // One that ends while it's read is gone, not a failure
      return groupAt(`${at}/${unit}`, unit, fields).pipe(
        Effect.orElseSucceed(() => undefined),
      );
    });

    return found.flatMap((group) =>
      group === undefined || group.pids.length === 0 ? [] : [group],
    );
  });

const short = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();

  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

/** What a group is running: what OpenCode was asked to run, or else its oldest process. */
export const textOf = (group: Group, command: Command | undefined) =>
  Effect.gen(function* () {
    if (command?.text !== undefined) return short(command.text);

    const fs = yield* FileSystem.FileSystem;

    const line = yield* fs
      .readFileString(`/proc/${group.pids[0]}/cmdline`)
      .pipe(Effect.orElseSucceed(() => ""));

    return short(line.replaceAll("\0", " ")) || group.unit;
  });

/** What a session and its subagents have running as it ends; nothing when it can't be told, as ending never fails over this. */
export const leftBy = (
  oc: OpenCode["Service"],
  session: SessionId,
  at?: string,
) =>
  Effect.gen(function* () {
    const found = yield* groups(at ?? (yield* slice));

    if (found.length === 0) return undefined;

    const tree = new Set(treeOf(yield* oc.list(), session));
    const { commands } = yield* running(oc);
    const left: Array<LeftRunning> = [];

    for (const group of found) {
      const owner = ownerOf(group, commands);

      if (owner === undefined || !tree.has(owner.session)) continue;

      left.push({
        group: group.unit,
        command: yield* textOf(group, owner.command),
        ...(group.since !== undefined && {
          since: DateTime.makeUnsafe(group.since),
        }),
        ...(group.memory !== undefined && { memory: group.memory }),
      });
    }

    return left.length === 0 ? undefined : left;
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.catchCause(() => Effect.succeed(undefined)),
  );
