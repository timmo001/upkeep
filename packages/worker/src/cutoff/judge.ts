/**
 * What's read of a group an ended agent left, and what's done with it. Nothing
 * is stopped unless it's known to do nothing by itself: a headless browser, or
 * a server listening on a port nobody uses. There's no list of the ways a
 * command can wait, which could never be complete. Nothing is paused either, as
 * a paused command can hold a lock others wait on.
 */
import type { LeftLimits } from "@upkeep/api/sessions/Schema";
import { Effect, FileSystem, type PlatformError } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export interface Process {
  readonly pid: number;
  readonly parent: number;
  readonly name: string;
  /** The command line as `/proc` has it, its parts ending in a zero byte. */
  readonly args: string;
  /** The letter of its state in `/proc/<pid>/stat`. */
  readonly state: string;
}

/** A flag of a command line, whether the parts are kept apart or a program rewrote them with spaces. */
const flag = (name: string) => new RegExp(`(^|[\\0 ])--${name}([=\\0 ]|$)`);

const headlessFlag = flag("headless");
const debugFlag = flag("(inspect|debug)(-brk|-wait)?");
const browserName = /^(chrome|chromium|headless_shell)/;
const debuggerName = /^(gdb|lldb|dlv)/;

const debugged = (each: Process) =>
  // Stopped or traced: someone is looking at it, or means to carry it on
  each.state === "T" ||
  each.state === "t" ||
  debuggerName.test(each.name) ||
  debugFlag.test(each.args) ||
  each.args.includes("debugpy");

const isHeadless = (processes: ReadonlyArray<Process>) =>
  processes.length > 0 &&
  processes.every((each) => browserName.test(each.name)) &&
  processes.some(
    (each) =>
      /^(chrome-headless|headless_shell)/.test(each.name) ||
      headlessFlag.test(each.args),
  );

/** `browser` is a headless one, `server` listens on a port; only those can be stopped. */
export type Kind = "browser" | "server" | "other";

export const kindOf = (
  processes: ReadonlyArray<Process>,
  /** Those that listen on a TCP port that isn't a debugger's. */
  listeners: ReadonlySet<number>,
): Kind => {
  if (processes.some(debugged)) return "other";

  if (isHeadless(processes)) return "browser";

  if (listeners.size === 0) return "other";

  const parents = new Map(processes.map((each) => [each.pid, each.parent]));

  const line = (pid: number) => {
    const found = new Set<number>();

    for (
      let at: number | undefined = pid;
      at !== undefined && !found.has(at);
      at = parents.get(at)
    )
      found.add(at);

    return found;
  };

  const above = new Set([...listeners].flatMap((pid) => [...line(pid)]));

  // Anything beside the server, such as a script that waits, is work of its own
  return processes.every(
    (each) =>
      above.has(each.pid) ||
      [...line(each.pid)].some((pid) => listeners.has(pid)),
  )
    ? "server"
    : "other";
};

/** What's read of a group before anything is done to it; undefined is "couldn't tell". */
export interface Facts {
  /** Seconds of processor used, its ended processes' too. */
  readonly processor: number | undefined;
  /** The most memory it has held, in bytes. */
  readonly peak: number | undefined;
  /** Paused by someone. */
  readonly frozen: boolean | undefined;
  readonly weight: number | undefined;
  readonly kind: Kind | undefined;
  /** A file open for writing that may be someone's work. */
  readonly writing: boolean | undefined;
  /** Someone outside it is connected to it, or, unless it's a browser, it's connected to something outside it. */
  readonly connected: boolean | undefined;
  /** What started a headless browser may still be driving it. */
  readonly driven: boolean | undefined;
  /** It holds what runs dev servers or terminals of the user's, or this worker. */
  readonly supervises: boolean | undefined;
}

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

/** Chrome's, Node's, Bun's and Python's debuggers listen here, which serves nothing. */
const debugPorts = new Set([
  5678, 6499, 9222, 9229, 9230, 9231, 9232, 9233, 9234, 9235, 9236, 9237, 9238,
  9239, 9240,
]);

/** From a network's sockets and those a group holds: whether it's connected beyond itself, and what it serves on. */
export const connections = (
  sockets: ReadonlyArray<Socket>,
  mine: ReadonlySet<string>,
) => {
  const pair = (local: string, remote: string) => {
    const a = addressOf(local);
    const b = addressOf(remote);

    return `${a.address}:${a.port} ${b.address}:${b.port}`;
  };

  const held = sockets.filter((each) => mine.has(each.inode));
  const own = new Set(held.map((each) => pair(each.local, each.remote)));

  const listening = held.filter((each) => !each.udp && each.state === "0A");

  const ports = new Set(listening.map((each) => addressOf(each.local).port));

  // Its own processes talking to each other aren't someone
  const outside = (each: Socket) => !own.has(pair(each.remote, each.local));

  // Someone else's connection to a port it listens on
  const incoming = sockets.some(
    (each) =>
      !each.udp &&
      (each.state === "01" || each.state === "03") &&
      ports.has(addressOf(each.local).port) &&
      outside(each),
  );

  return {
    incoming,
    connected:
      incoming ||
      held.some(
        (each) => (each.state === "01" || each.state === "02") && outside(each),
      ),
    served: new Set(
      listening.flatMap((each) =>
        debugPorts.has(parseInt(addressOf(each.local).port, 16))
          ? []
          : [each.inode],
      ),
    ),
  };
};

export interface UnixSocket {
  readonly inode: string;
  /** The inode at the other end, `0` with none. */
  readonly peer: string;
  readonly path: string;
  readonly state: string;
  /** The processes that hold it, as `ss` names them. */
  readonly holders: string;
}

/** What `ss -xnpH` prints, as `/proc/net/unix` doesn't say what's at the other end. */
export const unixIn = (printed: string): ReadonlyArray<UnixSocket> =>
  printed.split("\n").flatMap((line) => {
    const [, state, path, inode, peer, holders] =
      /^u_\w+\s+(\S+)\s+\d+\s+\d+\s+(.*?)\s+(\d+)\s+\S+\s+(\d+)\s*(.*)$/.exec(
        line,
      ) ?? [];

    return state === undefined ||
      path === undefined ||
      inode === undefined ||
      peer === undefined
      ? []
      : [{ state, path, inode, peer, holders: holders ?? "" }];
  });

// The system's log, buses and service manager, which nobody is waiting on
const plumbing =
  /^(\/run\/systemd\/(journal\/|notify$)|\/run\/dbus\/system_bus_socket$|\/run\/user\/\d+\/(bus|systemd\/notify)$)/;

/** Whether one of a group's sockets has something outside it at the other end. */
export const unixConnected = (
  sockets: ReadonlyArray<UnixSocket>,
  mine: ReadonlySet<string>,
) => {
  const byInode = new Map(sockets.map((each) => [each.inode, each]));

  return sockets.some((each) => {
    if (
      !mine.has(each.inode) ||
      each.state !== "ESTAB" ||
      each.peer === "0" ||
      mine.has(each.peer)
    )
      return false;

    const other = byInode.get(each.peer);

    return !(
      other !== undefined &&
      (plumbing.test(other.path) ||
        // A browser's own crash reporter, which stays behind as it moves out
        other.holders.includes('"chrome_crashpad'))
    );
  });
};

/** `read`, or `gone` where the process or file it's about has ended. */
const unlessGone = <A, R>(
  read: Effect.Effect<A, PlatformError.PlatformError, R>,
  gone: A,
) =>
  read.pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(gone)),
  );

const processOf = (pid: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const proc = `/proc/${pid}`;
    const stat = yield* unlessGone(fs.readFileString(`${proc}/stat`), "");

    if (stat === "") return [];

    // The name in brackets may hold spaces and brackets of its own
    const [state = "", parent] = stat
      .slice(stat.lastIndexOf(")") + 2)
      .split(" ");

    return [
      {
        pid,
        parent: Number(parent),
        state,
        name: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")),
        args: yield* unlessGone(fs.readFileString(`${proc}/cmdline`), ""),
      } satisfies Process,
    ];
  });

/**
 * What a headless browser holds open just to run: its throwaway profile under
 * `/tmp`, temp files already deleted, the certificate store every Chromium
 * opens and the service manager's sleep lock.
 */
const browsersOwn = (target: string, profile: string | undefined) =>
  (profile !== undefined && target.startsWith(`${profile}/`)) ||
  /^\/tmp\/\.org\.chromium\.Chromium\.\w+ \(deleted\)$/.test(target) ||
  /\/(\.pki|\.local\/share\/pki)\/nssdb\/(cert9|key4)\.db$/.test(target) ||
  /^\/run\/systemd\/inhibit\/\d+\.ref$/.test(target);

/** Whether a file held open is someone's work: anything on disk, the temp folders too. */
const isWork = (target: string, output: string | undefined) =>
  target.startsWith("/") &&
  target !== output &&
  !/^\/(dev|proc|sys)\//.test(target) &&
  !target.startsWith("/memfd:");

const unixSockets = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const printed = yield* spawner
    .string(ChildProcess.make("ss", ["-xnpH"]))
    .pipe(Effect.timeout("10 seconds"));

  // A machine always has some, so none is an answer that failed
  return printed.trim() === "" ? undefined : unixIn(printed);
});

const held = (pids: ReadonlyArray<number>, output: string | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const processes = (yield* Effect.forEach(pids, processOf)).flat();
    const headless = isHeadless(processes);

    const profile = headless
      ? processes
          .map((each) =>
            /--user-data-dir=(\/tmp\/[^\0 ]*[^\0 /])/.exec(each.args),
          )
          .find((match) => match !== null)?.[1]
      : undefined;

    const mine = new Map<string, number>();
    const networks = new Map<string, number>();
    let writing = false;

    for (const { pid } of processes) {
      const proc = `/proc/${pid}`;
      const network = yield* unlessGone(fs.readLink(`${proc}/ns/net`), "");

      if (network !== "") networks.set(network, pid);

      for (const fd of yield* unlessGone(fs.readDirectory(`${proc}/fd`), [])) {
        const target = yield* unlessGone(fs.readLink(`${proc}/fd/${fd}`), "");
        const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];

        if (inode !== undefined) mine.set(inode, pid);

        if (
          writing ||
          !isWork(target, output) ||
          (headless && browsersOwn(target, profile))
        )
          continue;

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

    const inodes = new Set(mine.keys());
    const network = connections(sockets, inodes);
    const unix = yield* unixSockets;

    const listeners = new Set(
      [...network.served].flatMap((inode) => mine.get(inode) ?? []),
    );

    const kind = kindOf(processes, listeners);
    const browser = kind === "browser";

    // A browser's own connections to its page or its maker keep nobody waiting
    const tcp = browser ? network.incoming : network.connected;

    return {
      writing,
      kind,
      connected:
        tcp || (unix === undefined ? undefined : unixConnected(unix, inodes)),
      driven: browser ? yield* drivenOf(processes) : false,
    };
  });

/** Init and the user's service manager, which only adopt what's left behind. */
const adopts = (pid: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    if (pid === 1) return true;

    const name = yield* fs.readFileString(`/proc/${pid}/comm`);
    const cgroup = yield* fs.readFileString(`/proc/${pid}/cgroup`);

    return name === "systemd\n" && /\/init\.scope\n?$/.test(cgroup);
  });

/** The pipe a process holds on a descriptor, and which way round: read or written. */
const pipeAt = (pid: number, fd: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const proc = `/proc/${pid}`;
    const pipe = yield* unlessGone(fs.readLink(`${proc}/fd/${fd}`), "");

    if (!pipe.startsWith("pipe:[")) return undefined;

    const info = yield* unlessGone(
      fs.readFileString(`${proc}/fdinfo/${fd}`),
      "",
    );

    const flags = /^flags:\s+(\d+)/m.exec(info)?.[1];

    return flags === undefined
      ? undefined
      : { pipe, mode: parseInt(flags, 8) & 3 };
  });

/** Whether a process holds the other end of one of these pipes; undefined where an agent's process won't say. */
const holdsOtherEnd = (pid: number, ends: ReadonlyMap<string, number>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    for (const fd of yield* fs.readDirectory(`/proc/${pid}/fd`)) {
      const held = yield* pipeAt(pid, fd);
      const theirs = held === undefined ? undefined : ends.get(held.pipe);

      if (theirs !== undefined && theirs !== held?.mode) return true;
    }

    return false;
  }).pipe(
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed(false),
    ),
    // Another user's, or one that hides itself, is only a driver among the agents
    Effect.catchReason("PlatformError", "PermissionDenied", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        const cgroup = yield* unlessGone(
          fs.readFileString(`/proc/${pid}/cgroup`),
          "",
        );

        return cgroup.includes("/app-agents.slice/") ? undefined : false;
      }),
    ),
  );

/**
 * Whether what started a headless browser may still be driving it: it's still
 * its parent, or holds a pipe to it, which no socket table shows. Undefined
 * where that can't be told.
 */
export const drivenOf = (processes: ReadonlyArray<Process>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const inside = new Set(processes.map((each) => each.pid));

    // The browser itself, not what it starts to draw or report crashes with
    const browsers = processes.filter(
      (each) =>
        !each.args.includes("--type=") &&
        !each.name.startsWith("chrome_crashpad"),
    );

    if (browsers.length === 0) return undefined;

    const ends = new Map<string, number>();

    for (const { pid, parent } of browsers) {
      if (!inside.has(parent)) {
        if (parent === 0) return undefined;

        if (!(yield* adopts(parent))) return true;
      }

      // Where `--remote-debugging-pipe` talks
      for (const fd of ["3", "4"]) {
        const held = yield* pipeAt(pid, fd);

        if (held !== undefined) ends.set(held.pipe, held.mode);
      }
    }

    if (ends.size === 0) return false;

    let unknown = false;

    for (const entry of yield* fs.readDirectory("/proc")) {
      const pid = Number(entry);

      if (!Number.isInteger(pid) || inside.has(pid)) continue;

      const holds = yield* holdsOtherEnd(pid, ends);

      if (holds === true) return true;

      unknown ||= holds === undefined;
    }

    return unknown ? undefined : false;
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
export const processorOf = (group: { readonly directory: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stat = yield* fs.readFileString(`${group.directory}/cpu.stat`);
    const usage = /^usage_usec (\d+)/m.exec(stat)?.[1];

    return usage === undefined ? undefined : Number(usage) / 1e6;
  }).pipe(Effect.orElseSucceed(() => undefined));

export const factsOf = (
  group: {
    readonly directory: string;
    readonly pids: ReadonlyArray<number>;
    readonly memory: number | undefined;
  },
  output: string | undefined,
) =>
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
        kind: undefined,
        connected: undefined,
        driven: undefined,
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

/** A command's own session, or the one at the top of those it's a subagent of. */
export interface Side {
  /** When the server says its agent ended; undefined while it hasn't. */
  readonly endedAt: number | undefined;
  /**
   * When OpenCode last changed it, endlessly while it's in a turn; undefined
   * where that can't be told. A chat carried on after it was archived is idle
   * between turns, so only this says so.
   */
  readonly changedAt: number | undefined;
}

/** How long after it ends OpenCode may still be writing what ending it did. */
const settling = 60_000;

/** When the agent a command is of ended; undefined unless both have, and neither has changed since. */
export const endedOf = (own: Side, root: Side) => {
  const over = ({ endedAt, changedAt }: Side) =>
    endedAt !== undefined &&
    changedAt !== undefined &&
    changedAt <= endedAt + settling
      ? endedAt
      : undefined;

  const mine = over(own);
  const top = over(root);

  return mine === undefined || top === undefined
    ? undefined
    : Math.max(mine, top);
};

export interface Seen {
  readonly now: number;
  /** When its agent ended; undefined while it's at work or carried on, or where that can't be told. */
  readonly endedAt: number | undefined;
  /** Started to outlive its agent; undefined where that can't be told. */
  readonly persistent: boolean | undefined;
  readonly facts: Facts;
  readonly samples: ReadonlyArray<Sample>;
  /** When it was last seen with something to lose, or that couldn't be told. */
  readonly heldAt: number | undefined;
  /** Put at the lowest priority, here. */
  readonly lowered: boolean;
  /** Someone undid what was done here, so nothing more is. */
  readonly letBe: boolean;
  /** When it was asked to stop. */
  readonly termedAt: number | undefined;
}

export type Verdict =
  | { readonly do: "nothing" | "stop" | "kill" | "slow" }
  /** Give it back its priority. */
  | { readonly do: "restore" }
  /** It's idle and stays, which is said once. */
  | { readonly do: "leave"; readonly why: string };

const leave = (why: string): Verdict => ({ do: "leave", why });

/** Why one that's idle isn't stopped; undefined when all that's known allows it. */
const keeps = ({ facts, persistent }: Seen) => {
  if (facts.kind === "other")
    return "Upkeep only stops a headless browser or a server nobody uses, and it isn't known to be either.";

  if (persistent === true) return "It was started to go on after its agent.";

  if (facts.writing === true) return "It has a file open for writing.";

  if (facts.connected === true)
    return facts.kind === "browser"
      ? "Something is connected to it."
      : "Something is connected to it, or it's connected to something else.";

  if (facts.driven === true) return "What started it is still running.";

  return facts.kind === undefined ||
    persistent === undefined ||
    facts.driven === undefined ||
    facts.writing === undefined ||
    facts.connected === undefined
    ? "Not all that says whether it's needed could be read."
    : undefined;
};

/** What to do with a group. Nothing is stopped on a reading that failed. */
export const judge = (
  seen: Seen,
  limits: LeftLimits,
  full: boolean,
): Verdict => {
  const { facts, now, lowered } = seen;

  // Replaced, moved or carried on: it's a working agent's again
  if (seen.endedAt === undefined)
    return { do: lowered ? "restore" : "nothing" };

  if (facts.supervises !== false)
    return facts.supervises === true
      ? leave("It runs a dev server's or a terminal's supervisor.")
      : { do: "nothing" };

  if (seen.letBe) return leave("Someone let it go on.");

  if (seen.termedAt !== undefined)
    return {
      do:
        now - seen.termedAt >= limits.killSeconds * 1000 &&
        facts.writing === false &&
        facts.connected === false &&
        facts.driven === false
          ? "kill"
          : "nothing",
    };

  // Someone paused it, or that can't be told
  if (facts.frozen !== false) return { do: "nothing" };

  const over = shareOver(seen.samples, now, limits.idleMinutes);
  const lately = shareOver(seen.samples, now, limits.busyMinutes);

  if (lately !== undefined && lately >= limits.idlePercent)
    return { do: lowered ? "nothing" : "slow" };

  if (over === undefined || lately === undefined || over >= limits.idlePercent)
    return { do: "nothing" };

  // It may only be quiet for being last in line, so it's counted again at its own priority
  if (lowered) return { do: full ? "nothing" : "restore" };

  if (now - seen.endedAt < limits.endedMinutes * 60_000)
    return { do: "nothing" };

  const why = keeps(seen);

  if (why !== undefined) return leave(why);

  return {
    do:
      seen.heldAt === undefined ||
      now - seen.heldAt >= limits.idleMinutes * 60_000
        ? "stop"
        : "nothing",
  };
};
