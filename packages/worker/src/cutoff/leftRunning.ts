/**
 * The groups agents' commands run in, and what an ended agent leaves running in
 * them: ending it stops its turn, not what it started in the background. Always
 * a whole group, never one process, and never a process's environment, which
 * holds secrets. A machine without these groups has none, and nothing is said.
 */
import { SessionId } from "@upkeep/api/ids";
import {
  type LeftLimits,
  LeftOutcome,
  type LeftOvers,
  LeftReport,
  type LeftRunning,
} from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import { OpenCode } from "@upkeep/opencode-client/Client";
import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Path,
  type PlatformError,
  Schema,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Identity } from "../runtime/Hello.ts";
import { unitOf } from "../runtime/Stopping.ts";
import { type Command, running } from "./commands.ts";
import { folder } from "./Guard.ts";
import { rootsIn, treeOf } from "./whose.ts";

const decodeSession = Schema.decodeUnknownSync(SessionId);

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
  /** In the browsers' slice, not an agent's. */
  readonly browser: boolean;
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

/** Where this user's groups are: the agents' commands, and the browsers that move themselves out of them. */
export interface Slices {
  readonly agents: string;
  readonly browsers: string;
}

/** From the worker's own `/proc/self/cgroup`. */
export const slicesIn = (cgroup: string): Slices | undefined => {
  const user = /^0::(.*\/user@\d+\.service)\//m.exec(cgroup)?.[1];

  if (user === undefined) return undefined;

  const app = `/sys/fs/cgroup${user}/app.slice`;

  return {
    agents: `${app}/app-agents.slice`,
    browsers: `${app}/app-org.chromium.Chromium.slice`,
  };
};

export const slices = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  return slicesIn(yield* fs.readFileString("/proc/self/cgroup"));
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
  browser: boolean,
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
      browser,
    } satisfies Group;
  });

/** The groups of one slice that still have processes. */
const groupsOf = (at: string, browser: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    if (!(yield* fs.exists(at))) return [];

    // A run's own block is its run's and the worker's to end
    const units = (yield* fs.readDirectory(at)).filter(
      (name) =>
        (name.endsWith(".scope") || name.endsWith(".service")) &&
        !name.startsWith("upkeep-run-"),
    );

    if (units.length === 0) return [];

    const properties = yield* shown(units);

    const found = yield* Effect.forEach(units, (unit) => {
      const fields = properties.get(unit);

      // Of an agent's services, only a job's: the rest are the user's own
      if (
        fields === undefined ||
        (unit.endsWith(".service") &&
          (browser ||
            fields.get("Description")?.startsWith("Code Mode job ") !== true))
      )
        return Effect.succeed(undefined);

      // One that ends while it's read is gone, not a failure
      return groupAt(`${at}/${unit}`, unit, fields, browser).pipe(
        Effect.orElseSucceed(() => undefined),
      );
    });

    return found.flatMap((group) =>
      group === undefined || group.pids.length === 0 ? [] : [group],
    );
  });

/** The agents' commands and background jobs, and the browsers, that still have processes. */
export const groups = (at: Slices | undefined) =>
  at === undefined
    ? Effect.succeed([])
    : Effect.zipWith(
        groupsOf(at.agents, false),
        groupsOf(at.browsers, true),
        (agents, browsers) => [...agents, ...browsers],
      );

/** A browser's main process: the one its group is named for, or else its oldest. */
const mainOf = (group: Group) => {
  const named = Number(/-(\d+)\.scope$/.exec(group.unit)?.[1]);

  return group.pids.includes(named) ? named : group.pids[0];
};

/**
 * Whose a browser is: Chromium moves out of its command's group as it starts,
 * so it's the session's whose group holds its main process's living parent.
 * With none there, it has no known owner.
 */
export const parentOwner = (
  group: Group,
  /** The session of each process in an agent's group. */
  sessionOf: ReadonlyMap<number, string>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    let pid = mainOf(group);

    while (pid !== undefined && pid > 1) {
      const session = sessionOf.get(pid);

      if (session !== undefined) return session;

      const stat: string = yield* fs.readFileString(`/proc/${pid}/stat`);

      // The name in brackets may hold spaces and brackets of its own
      pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    }

    return undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));

/** What's read of a group before anything is done to it; undefined is "couldn't tell". */
export interface Facts {
  /** Seconds of processor used, its ended processes' too. */
  readonly processor: number | undefined;
  /** The most memory it has held, in bytes. */
  readonly peak: number | undefined;
  /** Paused. */
  readonly frozen: boolean | undefined;
  readonly weight: number | undefined;
  /** A file open for writing outside the temp folders. */
  readonly writing: boolean | undefined;
  /** Someone outside it is connected to a port it listens on. */
  readonly connected: boolean | undefined;
  /** It has a connection to another machine. */
  readonly away: boolean | undefined;
  /** It waits to act later, or was started to outlive its agent. */
  readonly waiting: boolean | undefined;
  /** It holds what runs dev servers or terminals of the user's, or this worker. */
  readonly supervises: boolean | undefined;
}

// A file under these is nobody's work, and neither is one with no name on disk
const scratch = ["/tmp/", "/var/tmp/", "/dev/", "/proc/", "/sys/", "/run/"];

const isWork = (target: string, output: string | undefined) =>
  target.startsWith("/") &&
  target !== output &&
  !target.startsWith("/memfd:") &&
  !scratch.some((folder) => target.startsWith(folder));

/** An address as `/proc/net` writes it, with an IPv4 one inside IPv6 as itself. */
const addressOf = (end: string) => {
  const [address = "", port = ""] = end.split(":");

  return {
    address: address.startsWith("0000000000000000FFFF0000")
      ? address.slice(24)
      : address,
    port,
  };
};

const otherMachine = (local: string, remote: string) => {
  const { address } = addressOf(remote);

  return !(
    /^0+$/.test(address) ||
    (address.length === 8 && address.endsWith("7F")) ||
    address === "00000000000000000000000001000000" ||
    address === addressOf(local).address
  );
};

export interface Socket {
  readonly udp: boolean;
  readonly local: string;
  readonly remote: string;
  readonly state: string;
  readonly inode: string;
}

export const socketsIn = (table: string, udp: boolean): ReadonlyArray<Socket> =>
  table
    .split("\n")
    .slice(1)
    .flatMap((line) => {
      const [, local, remote, state, , , , , , inode] = line
        .trim()
        .split(/\s+/);

      return local === undefined ||
        remote === undefined ||
        state === undefined ||
        inode === undefined
        ? []
        : [{ udp, local, remote, state, inode }];
    });

/** From a network's sockets and those a group holds: whether anyone else is connected to it, and whether it's connected to another machine. */
export const connections = (
  sockets: ReadonlyArray<Socket>,
  mine: ReadonlySet<string>,
) => {
  const tcp = sockets.filter((each) => !each.udp);

  const pair = (local: string, remote: string) => {
    const a = addressOf(local);
    const b = addressOf(remote);

    return `${a.address}:${a.port} ${b.address}:${b.port}`;
  };

  const own = new Set(
    tcp.flatMap((each) =>
      mine.has(each.inode) ? [pair(each.local, each.remote)] : [],
    ),
  );

  const listening = new Set(
    tcp.flatMap((each) =>
      each.state === "0A" && mine.has(each.inode)
        ? [addressOf(each.local).port]
        : [],
    ),
  );

  return {
    connected: tcp.some(
      (each) =>
        (each.state === "01" || each.state === "03") &&
        listening.has(addressOf(each.local).port) &&
        // Its own processes talking to each other aren't someone
        !own.has(pair(each.remote, each.local)),
    ),
    away: sockets.some(
      (each) =>
        mine.has(each.inode) &&
        (each.state === "01" || each.state === "02") &&
        otherMachine(each.local, each.remote),
    ),
  };
};

/** `read`, or `gone` where the process or file it's about has ended. */
const unlessGone = <A, R>(
  read: Effect.Effect<A, PlatformError.PlatformError, R>,
  gone: A,
) =>
  read.pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(gone)),
  );

/** Whether a process is one that waits for a moment to act, which looks idle until then. */
export const waits = (name: string, commandLine: string) =>
  /^(sleep|inotifywait)\n?$/.test(name) ||
  (/^tail\n?$/.test(name) && commandLine.includes("\0--pid"));

const held = (pids: ReadonlyArray<number>, output: string | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const mine = new Set<string>();
    const networks = new Map<string, number>();
    let writing = false;
    let waiting = false;

    for (const pid of pids) {
      const proc = `/proc/${pid}`;
      const network = yield* unlessGone(fs.readLink(`${proc}/ns/net`), "");

      waiting ||= waits(
        yield* unlessGone(fs.readFileString(`${proc}/comm`), ""),
        yield* unlessGone(fs.readFileString(`${proc}/cmdline`), ""),
      );

      if (network !== "") networks.set(network, pid);

      for (const fd of yield* unlessGone(fs.readDirectory(`${proc}/fd`), [])) {
        const target = yield* unlessGone(fs.readLink(`${proc}/fd/${fd}`), "");
        const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];

        if (inode !== undefined) mine.add(inode);

        if (writing || !isWork(target, output)) continue;

        const info = yield* unlessGone(
          fs.readFileString(`${proc}/fdinfo/${fd}`),
          "",
        );

        const flags = /^flags:\s+(\d+)/m.exec(info)?.[1];

        // The last two bits: read only is 0
        writing = flags !== undefined && (parseInt(flags, 8) & 3) !== 0;
      }
    }

    const sockets: Array<Socket> = [];

    for (const pid of networks.values())
      for (const table of ["tcp", "tcp6", "udp", "udp6"])
        sockets.push(
          ...socketsIn(
            yield* unlessGone(
              fs.readFileString(`/proc/${pid}/net/${table}`),
              "",
            ),
            table.startsWith("udp"),
          ),
        );

    return { writing, waiting, ...connections(sockets, mine) };
  });

const supervisesIn = (pids: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    for (const pid of pids) {
      const name = yield* unlessGone(
        fs.readFileString(`/proc/${pid}/comm`),
        "",
      );

      if (pid === process.pid || /^(pitchfork|herdr)/.test(name)) return true;
    }

    return false;
  });

/** Seconds of processor a group has used, its ended processes' too. */
const processorOf = (group: Group) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stat = yield* fs.readFileString(`${group.directory}/cpu.stat`);
    const usage = /^usage_usec (\d+)/m.exec(stat)?.[1];

    return usage === undefined ? undefined : Number(usage) / 1e6;
  }).pipe(Effect.orElseSucceed(() => undefined));

export const factsOf = (group: Group, output: string | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const value = (file: string) =>
      fs
        .readFileString(`${group.directory}/${file}`)
        .pipe(Effect.orElseSucceed(() => undefined));

    const number = (text: string | undefined) =>
      text === undefined || Number.isNaN(Number(text))
        ? undefined
        : Number(text);

    const frozen = (yield* value("cgroup.freeze"))?.trim();

    const holds = yield* held(group.pids, output).pipe(
      Effect.orElseSucceed(() => ({
        writing: undefined,
        connected: undefined,
        away: undefined,
        waiting: undefined,
      })),
    );

    return {
      processor: yield* processorOf(group),
      peak: number(yield* value("memory.peak")) ?? group.memory,
      frozen: frozen === undefined ? undefined : frozen === "1",
      weight: number(yield* value("cpu.weight")),
      supervises: yield* supervisesIn(group.pids).pipe(
        Effect.orElseSucceed(() => undefined),
      ),
      ...holds,
    } satisfies Facts;
  });

/** Processor seconds used by a moment, one a look, oldest first. */
export type Sample = readonly [at: number, processor: number];

/** The share of one core, in percent, over at least the last `minutes`; undefined until it's been watched that long. */
export const shareOver = (
  samples: ReadonlyArray<Sample>,
  now: number,
  minutes: number,
) => {
  const latest = samples.at(-1);

  const before = samples.findLast(([at]) => at <= now - minutes * 60_000);

  if (latest === undefined || latest[0] !== now || before === undefined)
    return undefined;

  return (
    ((latest[1] - before[1]) / Math.max(1, (now - before[0]) / 1000)) * 100
  );
};

export interface Seen {
  readonly now: number;
  /** When its agent ended; undefined while it's at work or carried on. */
  readonly endedAt: number | undefined;
  readonly facts: Facts;
  readonly samples: ReadonlyArray<Sample>;
  /** When it was first watched since its agent ended. */
  readonly watchedAt: number;
  /** When it was last seen with something to lose, or that couldn't be told. */
  readonly heldAt: number | undefined;
  /** Put at the lowest priority, here. */
  readonly lowered: boolean;
  /** Paused, here. */
  readonly paused: boolean;
  /** Someone undid what was done here, so nothing more is. */
  readonly letBe: boolean;
  /** When it was asked to stop. */
  readonly termedAt: number | undefined;
}

export type Verdict =
  | { readonly do: "nothing" | "stop" | "kill" | "slow" | "pause" }
  /** Unpause it. */
  | { readonly do: "resume" }
  /** Give it back its priority. */
  | { readonly do: "restore" }
  | { readonly do: "leave"; readonly why: string };

/** What to do with a group. Nothing that could lose work is done on a reading that failed. */
export const judge = (
  seen: Seen,
  limits: LeftLimits,
  full: boolean,
): Verdict => {
  const { facts, now, paused, lowered } = seen;

  // Replaced, moved or waiting to carry on: it's a working agent's again
  if (seen.endedAt === undefined)
    return { do: paused ? "resume" : lowered ? "restore" : "nothing" };

  if (facts.supervises !== false) {
    if (paused) return { do: "resume" };

    return facts.supervises === true
      ? {
          do: "leave",
          why: "It runs a dev server's or a terminal's supervisor.",
        }
      : { do: "nothing" };
  }

  if (seen.letBe) return { do: "leave", why: "Someone let it go on." };

  if (seen.termedAt !== undefined)
    return {
      do:
        now - seen.termedAt >= limits.killSeconds * 1000 &&
        facts.writing === false
          ? "kill"
          : "nothing",
    };

  // Paused uses no processor, which says nothing about whether it's idle
  if (paused) return { do: full ? "nothing" : "resume" };

  // Someone else paused it, or that can't be told
  if (facts.frozen !== false) return { do: "nothing" };

  const over = shareOver(seen.samples, now, limits.idleMinutes);
  const lately = shareOver(seen.samples, now, limits.busyMinutes);
  const idleFor = limits.idleMinutes * 60_000;
  const endedLong = now - seen.endedAt >= limits.endedMinutes * 60_000;

  // Stopping these would lose nothing on disk, and nobody is on the other end
  const harmless =
    facts.writing === false &&
    facts.connected === false &&
    facts.away === false &&
    facts.waiting === false;

  if (
    harmless &&
    over !== undefined &&
    over < limits.idlePercent &&
    lately !== undefined &&
    lately < limits.idlePercent &&
    (seen.heldAt === undefined || now - seen.heldAt >= idleFor)
  ) {
    // It may only be quiet for being last in line, so it's counted again at its own priority
    if (lowered) return { do: full ? "nothing" : "restore" };

    return { do: endedLong ? "stop" : "nothing" };
  }

  if (lately !== undefined && lately >= limits.idlePercent) {
    if (full && facts.away === false && facts.connected === false)
      return { do: "pause" };

    return { do: lowered ? "nothing" : "slow" };
  }

  const kept =
    endedLong &&
    now - seen.watchedAt >= idleFor &&
    (!harmless || over === undefined);

  return { do: kept && !lowered ? "slow" : "nothing" };
};

const Tracked = Schema.Struct({
  session: Schema.String,
  root: Schema.String,
  command: Schema.String,
  output: Schema.optionalKey(Schema.String),
  watchedAt: Schema.Finite,
  samples: Schema.Array(Schema.Tuple([Schema.Finite, Schema.Finite])),
  heldAt: Schema.optionalKey(Schema.Finite),
  /** Set once its agent has been seen to have ended. */
  left: Schema.optionalKey(Schema.Boolean),
  directory: Schema.String,
  lowered: Schema.optionalKey(Schema.Boolean),
  paused: Schema.optionalKey(Schema.Boolean),
  letBe: Schema.optionalKey(Schema.Boolean),
  /** Once seen to wait, or started to outlive its agent: never stopped. */
  waits: Schema.optionalKey(Schema.Boolean),
  termedAt: Schema.optionalKey(Schema.Finite),
  peak: Schema.optionalKey(Schema.Finite),
  /** Set once its working agent has been asked whether it's still needed. */
  asked: Schema.optionalKey(Schema.Boolean),
  /** What's been reported of it, once each. */
  told: Schema.Array(LeftOutcome),
});

const State = Schema.fromJsonString(
  Schema.Struct({
    groups: Schema.Record(Schema.String, Tracked),
    /** Reports the server hasn't had yet. */
    reports: Schema.Array(LeftReport),
    /** Browsers with no known owner already reported. */
    strays: Schema.Array(Schema.String),
  }),
);

type Kept = Schema.Schema.Type<typeof Tracked>;

const stateFile = Effect.gen(function* () {
  const path = yield* Path.Path;

  return path.join(yield* folder, "worker-left-running.json");
});

const readState = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.readFileString(yield* stateFile).pipe(
    Effect.flatMap(Schema.decodeEffect(State)),
    Effect.orElseSucceed(() => ({ groups: {}, reports: [], strays: [] })),
  );
});

const writeState = (state: Schema.Schema.Type<typeof State>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = yield* stateFile;

    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(
      `${file}.new`,
      yield* Schema.encodeEffect(State)(state),
    );
    yield* fs.rename(`${file}.new`, file);
  });

/** Whether a systemd command went through. */
const ran = (command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    return yield* spawner.exitCode(
      ChildProcess.make(command, args, { stdout: "ignore", stderr: "ignore" }),
    );
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.map((code) => Number(code) === 0),
    Effect.orElseSucceed(() => false),
  );

const systemctl = (...args: ReadonlyArray<string>) =>
  ran("systemctl", ["--user", ...args]);

const thawer = (unit: string) =>
  `upkeep-thaw-${unit.replace(/\.(scope|service)$/, "")}.service`;

/**
 * Pauses a group, only once a unit of its own is waiting for this process to
 * end, however it ends, to unpause it: a paused group is never left behind by a
 * worker that restarts, crashes or stops.
 */
const pause = (unit: string) =>
  Effect.gen(function* () {
    yield* systemctl("stop", thawer(unit));

    const waiting = yield* ran("systemd-run", [
      "--user",
      "--quiet",
      "--collect",
      `--unit=${thawer(unit)}`,
      "--",
      "/bin/sh",
      "-c",
      'tail --pid="$1" -f /dev/null; systemctl --user thaw "$2"',
      "sh",
      String(process.pid),
      unit,
    ]);

    return waiting && (yield* systemctl("freeze", unit));
  });

const resume = (unit: string) =>
  systemctl("thaw", unit).pipe(
    Effect.tap((thawed) =>
      thawed ? systemctl("stop", thawer(unit)) : Effect.void,
    ),
  );

const priority = (unit: string, weight: string) =>
  systemctl(
    "set-property",
    "--runtime",
    unit,
    `CPUWeight=${weight}`,
    `IOWeight=${weight}`,
  );

/** Unpauses whatever was paused here, as nothing now says it should stay so. */
export const release = Effect.gen(function* () {
  const state = yield* readState;
  const groups = { ...state.groups };

  for (const [unit, kept] of Object.entries(groups)) {
    if (kept.paused !== true) continue;

    if (yield* resume(unit)) groups[unit] = { ...kept, paused: false };
  }

  yield* writeState({ ...state, groups });
});

/** One look at the groups in a slice: whose they are, and what's done with those an ended agent left. */
export const look = (at: Slices) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const oc = yield* OpenCode;
    const sessions = yield* Sessions.Service;
    const { machine } = yield* Identity;
    const state = yield* readState;
    const found = yield* groups(at);

    if (
      found.every((group) => group.browser) &&
      state.reports.length === 0 &&
      Object.keys(state.groups).length === 0
    )
      return;

    const now = yield* Clock.currentTimeMillis;
    const tracked = new Map<string, Kept>(Object.entries(state.groups));
    const reports = [...state.reports];
    let strays: ReadonlyArray<string> = state.strays;
    const strangers = found.filter((group) => !tracked.has(group.unit));

    const save = () =>
      writeState({ groups: Object.fromEntries(tracked), reports, strays });

    // Noted while OpenCode still lists them and a browser's parent lives
    if (strangers.length > 0) {
      const { commands } = yield* running(oc);
      const rootOf = rootsIn(yield* oc.list());

      const owners = yield* ownersOf(
        found,
        commands,
        new Map([...tracked].map(([unit, kept]) => [unit, kept.session])),
      );

      for (const group of strangers) {
        const owner = owners.get(group.unit);

        if (owner === undefined) continue;

        const output = owner.command?.output;

        tracked.set(group.unit, {
          session: owner.session,
          root: rootOf(owner.session),
          command: yield* textOf(group, owner.command),
          directory: group.directory,
          ...(output !== undefined && { output }),
          ...(owner.command?.persistent === true && { waits: true }),
          watchedAt: now,
          samples: [],
          told: [],
        });
      }

      // Kept even when the server can't be asked
      yield* save();
    }

    const asked = new Set(
      [...tracked.values()].flatMap((kept) => [kept.session, kept.root]),
    );

    const answer = yield* sessions.leftOvers({
      machine,
      sessions: [...asked].map((id) => decodeSession(id)),
      reports,
    });

    reports.length = 0;

    const { limits, full } = answer;

    const agents = new Map<string, (typeof answer.agents)[number]>(
      answer.agents.map((agent) => [agent.session, agent]),
    );

    const active = new Set(yield* oc.active());

    const long: Array<
      NonNullable<LeftOvers["long"]>[number] & { readonly unit: string }
    > = [];

    const window = Math.max(limits.idleMinutes, limits.busyMinutes) * 60_000;

    // A browser left without a window and no known owner is only listed
    for (const group of found) {
      if (
        !group.browser ||
        tracked.has(group.unit) ||
        strays.includes(group.unit) ||
        group.since === undefined ||
        now - group.since < limits.endedMinutes * 60_000
      )
        continue;

      const command = yield* textOf(group, undefined);

      if (!command.includes("--headless")) continue;

      strays = [...strays, group.unit];
      reports.push({
        group: group.unit,
        outcome: "left",
        command,
        why: "Nothing says whose it is, so it's only listed.",
        ...(group.memory !== undefined && { memory: group.memory }),
      });
    }

    strays = strays.filter((unit) => found.some((each) => each.unit === unit));

    for (const [unit, before] of tracked) {
      const group = found.find((each) => each.unit === unit);
      let kept = before;

      const tell = (outcome: LeftOutcome, why?: string) => {
        if (kept.told.includes(outcome)) return;

        const processor = kept.samples.at(-1)?.[1];

        reports.push({
          session: decodeSession(kept.session),
          group: unit,
          outcome,
          command: kept.command,
          ...(why !== undefined && { why }),
          ...(processor !== undefined && { processor }),
          ...(kept.peak !== undefined && { memory: kept.peak }),
          ...(kept.output !== undefined && { output: kept.output }),
        });
        kept = { ...kept, told: [...kept.told, outcome] };
      };

      if (group === undefined) {
        // Only one whose directory is gone has ended; else it wasn't read
        if (yield* fs.exists(kept.directory)) continue;

        if (kept.termedAt !== undefined)
          tell(
            "stopped",
            `It had been idle for over ${limits.idleMinutes} min.`,
          );
        else if (kept.left === true && kept.told.length === 0)
          tell("left", "It ended by itself.");

        if (kept.paused === true) yield* systemctl("stop", thawer(unit));

        tracked.delete(unit);
        continue;
      }

      const agent = agents.get(kept.session) ?? agents.get(kept.root);

      // One the server doesn't know isn't Upkeep's to touch
      if (agent === undefined) continue;

      const endedAt =
        agent.endedAt === undefined ||
        active.has(kept.session) ||
        active.has(kept.root)
          ? undefined
          : DateTime.toEpochMillis(agent.endedAt);

      if (
        endedAt === undefined &&
        kept.lowered !== true &&
        kept.paused !== true
      ) {
        const processor =
          kept.asked === true || group.browser
            ? undefined
            : yield* processorOf(group);

        if (
          processor !== undefined &&
          processor >= (limits.tellSeconds ?? 3600)
        )
          long.push({
            unit,
            session: decodeSession(
              agents.has(kept.session) ? kept.session : kept.root,
            ),
            command: kept.command,
            processor,
          });

        tracked.set(unit, { ...kept, watchedAt: now, samples: [] });
        continue;
      }

      const reading = yield* factsOf(group, kept.output);

      // Seen to wait once, or started to outlive its agent, it stays so
      const facts =
        kept.waits === true ? { ...reading, waiting: true } : reading;

      // Unpaused, or given its priority back, by someone else: on their word
      const theirs =
        (kept.paused === true && facts.frozen === false) ||
        (kept.lowered === true &&
          facts.weight !== undefined &&
          facts.weight !== 1);

      const samples: Array<Sample> = [
        ...kept.samples,
        ...(facts.processor === undefined
          ? []
          : [[now, facts.processor] as const]),
      ];

      // The newest from before the longest window stays, to measure from
      const first = samples.findLastIndex(([each]) => each <= now - window);

      // Paused time doesn't count towards being idle
      const holds =
        kept.paused === true ||
        facts.writing !== false ||
        facts.connected !== false ||
        facts.away !== false ||
        facts.waiting !== false ||
        facts.processor === undefined;

      kept = {
        ...kept,
        ...(endedAt !== undefined && { left: true }),
        ...(theirs && { letBe: true, paused: false, lowered: false }),
        ...(holds && { heldAt: now }),
        ...(facts.waiting === true && { waits: true }),
        ...(facts.peak !== undefined && { peak: facts.peak }),
        samples: samples.slice(Math.max(0, first)),
      };

      const verdict = judge(
        {
          now,
          endedAt,
          facts,
          samples: kept.samples,
          watchedAt: kept.watchedAt,
          // This look's own are in the facts
          heldAt: before.heldAt,
          lowered: kept.lowered === true,
          paused: kept.paused === true,
          letBe: kept.letBe === true,
          termedAt: kept.termedAt,
        },
        limits,
        full,
      );

      if (verdict.do === "leave") tell("left", verdict.why);
      else if (verdict.do === "stop") {
        if (yield* systemctl("kill", "--signal=SIGTERM", unit))
          kept = { ...kept, termedAt: now };
      } else if (verdict.do === "kill")
        yield* systemctl("kill", "--signal=SIGKILL", unit);
      else if (verdict.do === "slow") {
        if (yield* priority(unit, "1")) {
          kept = { ...kept, lowered: true };
          tell("slowed");
        }
      } else if (verdict.do === "pause") {
        // Written first, so a worker that dies here still knows to unpause it
        tracked.set(unit, { ...kept, paused: true });
        yield* save();

        if (yield* pause(unit)) {
          kept = { ...kept, paused: true };
          tell("paused");
        }
      } else if (verdict.do === "resume") {
        if (yield* resume(unit)) {
          kept = { ...kept, paused: false };
          tell(
            "resumed",
            endedAt === undefined
              ? "Its agent carries on."
              : "The machine has room again.",
          );
        }
      } else if (verdict.do === "restore") {
        if (yield* priority(unit, ""))
          kept = { ...kept, lowered: false, heldAt: now };
      }

      tracked.set(unit, kept);
    }

    yield* save();

    if (reports.length === 0 && long.length === 0) return;

    // Now rather than in a minute: agents are asked by these
    yield* sessions.leftOvers({ machine, sessions: [], reports, long });
    reports.length = 0;

    // Only once they've been asked
    for (const { unit } of long) {
      const kept = tracked.get(unit);

      if (kept !== undefined) tracked.set(unit, { ...kept, asked: true });
    }

    yield* save();
  }).pipe(
    // Nothing stays paused with no word from the server
    Effect.tapCause(() => release.pipe(Effect.ignore)),
  );

/**
 * Looks once a minute, only in a worker that's a user service: one run by hand
 * or by a test leaves this machine's groups alone.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const cgroup = yield* fs
      .readFileString("/proc/self/cgroup")
      .pipe(Effect.orElseSucceed(() => ""));

    const at = slicesIn(cgroup);

    if (at === undefined || unitOf(cgroup) === undefined) return;

    yield* Effect.addFinalizer(() => release.pipe(Effect.ignore));

    // The last run may have ended with something paused
    yield* release.pipe(Effect.ignore);

    yield* look(at).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("Couldn't look at what ended agents left", cause),
      ),
      Effect.andThen(Effect.sleep("1 minute")),
      Effect.forever,
      Effect.forkScoped,
    );
  }),
);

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

/** Each group's owner, of those with one known: by its own description or command, and for a browser by its parent. */
export const ownersOf = (
  found: ReadonlyArray<Group>,
  commands: ReadonlyArray<Command>,
  /** Sessions already known by unit, which OpenCode may have forgotten. */
  known: ReadonlyMap<string, string> = new Map(),
) =>
  Effect.gen(function* () {
    const owners = new Map<
      string,
      { readonly session: string; readonly command: Command | undefined }
    >();

    const sessionOf = new Map<number, string>();

    for (const group of found) {
      if (group.browser) continue;

      const owner = ownerOf(group, commands);
      const session = known.get(group.unit) ?? owner?.session;

      if (session === undefined) continue;

      owners.set(group.unit, { session, command: owner?.command });

      for (const pid of group.pids) sessionOf.set(pid, session);
    }

    for (const group of found) {
      if (!group.browser) continue;

      const session =
        known.get(group.unit) ?? (yield* parentOwner(group, sessionOf));

      if (session !== undefined)
        owners.set(group.unit, { session, command: undefined });
    }

    return owners;
  });

/** What a session and its subagents have running as it ends; nothing when it can't be told, as ending never fails over this. */
export const leftBy = (
  oc: OpenCode["Service"],
  session: SessionId,
  at?: Slices,
) =>
  Effect.gen(function* () {
    const found = yield* groups(at ?? (yield* slices));

    if (found.length === 0) return undefined;

    const tree = new Set(treeOf(yield* oc.list(), session));
    const { commands } = yield* running(oc);
    const owners = yield* ownersOf(found, commands);
    const left: Array<LeftRunning> = [];

    for (const group of found) {
      const owner = owners.get(group.unit);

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
