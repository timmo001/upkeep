/**
 * The groups agents' commands run in, and what an ended agent leaves running in
 * them: ending it stops its turn, not what it started in the background. Only
 * commands of sessions Upkeep started: a session it only linked is the user's
 * own. Always a whole group, never one process, and never a process's
 * environment, which holds secrets. A machine without these groups has none,
 * and nothing is said. What's done with each is `judge`'s to say.
 */
import type { WorkerStopLeft } from "@upkeep/api/channel";
import { SessionId } from "@upkeep/api/ids";
import {
  type LeftAnswer,
  type LeftLimits,
  type LeftOutcome,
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
  Option,
  Path,
  Schedule,
  Schema,
  Semaphore,
  Struct,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Identity } from "../runtime/Hello.ts";
import { unitOf } from "../runtime/Stopping.ts";
import { type Command, running } from "./commands.ts";
import { folder } from "./Guard.ts";
import {
  endedOf,
  factsOf,
  judge,
  processorOf,
  type Sample,
  type Seen,
} from "./judge.ts";
import { treeOf } from "./whose.ts";

const decodeSession = Schema.decodeUnknownSync(SessionId);

export interface Group {
  readonly unit: string;
  /** Systemd's InvocationID: a new unit under an old name has a new one. */
  readonly invocation: string | undefined;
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

/** A description as the command wrapper or Code Mode's jobs write it; any other mention of a session says nothing. */
const described =
  /^(?:OpenCode agent command|Code Mode job \S+) (ses_[0-9A-Za-z]+)$/;

export interface Owner {
  readonly session: string;
  /** Started to outlive its agent; undefined where that can't be told. */
  readonly persistent: boolean | undefined;
  readonly command?: Command | undefined;
}

/**
 * Whose a group is: the session of the command of OpenCode's it started as, or
 * else the one its description names. Where the two differ it's nobody's.
 */
export const ownerOf = (
  group: Pick<Group, "unit" | "description">,
  commands: ReadonlyArray<Command>,
): Owner | undefined => {
  const command = commandOf(group.unit, commands);
  const named = described.exec(group.description)?.[1];

  if (command !== undefined && named !== undefined && command.session !== named)
    return undefined;

  const session = command?.session ?? named;

  if (session === undefined) return undefined;

  // Only OpenCode's list says so of the wrapper's commands; no other can be
  const unlisted = wrapped.test(group.unit) ? undefined : false;

  return {
    session,
    command,
    persistent: command === undefined ? unlisted : command.persistent === true,
  };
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
        "--property=Id,Description,ActiveEnterTimestamp,InvocationID",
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
      invocation: fields.get("InvocationID") || undefined,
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
 * so it's the owner's whose group holds its main process's living parent.
 * With none there, it has no known owner.
 */
export const parentOwner = <A>(
  group: Group,
  /** The owner of each process in an agent's group. */
  ownerOfProcess: ReadonlyMap<number, A>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    let pid = mainOf(group);

    while (pid !== undefined && pid > 1) {
      const owner = ownerOfProcess.get(pid);

      if (owner !== undefined) return owner;

      const stat: string = yield* fs.readFileString(`/proc/${pid}/stat`);

      // The name in brackets may hold spaces and brackets of its own
      pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    }

    return undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));

const Tracked = Schema.Struct({
  /** Left out by a version before, whose entries are only put back as they were. */
  invocation: Schema.optionalKey(Schema.String),
  session: Schema.String,
  /** Its session and those it's a subagent of, up to the top. */
  chain: Schema.optionalKey(Schema.Array(Schema.String)),
  command: Schema.optionalKey(Schema.String),
  output: Schema.optionalKey(Schema.String),
  persistent: Schema.optionalKey(Schema.Boolean),
  samples: Schema.Array(Schema.Tuple([Schema.Finite, Schema.Finite])),
  heldAt: Schema.optionalKey(Schema.Finite),
  /** Set once its agent has been seen to have ended. */
  left: Schema.optionalKey(Schema.Boolean),
  directory: Schema.String,
  /** Only a version before slowed or paused anything. */
  lowered: Schema.optionalKey(Schema.Boolean),
  paused: Schema.optionalKey(Schema.Boolean),
  termedAt: Schema.optionalKey(Schema.Finite),
  peak: Schema.optionalKey(Schema.Finite),
  /** Set once its working agent has been asked whether it's still needed. */
  asked: Schema.optionalKey(Schema.Boolean),
  /** What's been reported of it, once each. */
  told: Schema.Array(Schema.String),
});

const State = Schema.fromJsonString(
  Schema.Struct({
    groups: Schema.Record(Schema.String, Tracked),
    /** Reports the server hasn't had yet; one it no longer takes is dropped. */
    reports: Schema.Array(Schema.Unknown),
    /** Browsers with no known owner already reported. */
    strays: Schema.Array(Schema.String),
  }),
);

type Kept = Schema.Schema.Type<typeof Tracked>;

const decodeReport = Schema.decodeUnknownOption(LeftReport);

const reportOf = (
  unit: string,
  kept: Kept,
  outcome: LeftOutcome,
  why: string | undefined,
  memory: number | undefined,
): LeftReport => {
  const processor = kept.samples.at(-1)?.[1];

  return {
    session: decodeSession(kept.session),
    group: unit,
    ...(kept.invocation !== undefined && { invocation: kept.invocation }),
    outcome,
    command: kept.command ?? unit,
    ...(why !== undefined && { why }),
    ...(processor !== undefined && { processor }),
    ...(memory !== undefined && { memory }),
    ...(kept.output !== undefined && { output: kept.output }),
  };
};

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
const systemctl = (...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    return yield* spawner.exitCode(
      ChildProcess.make("systemctl", ["--user", ...args], {
        stdout: "ignore",
        stderr: "ignore",
      }),
    );
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.map((code) => Number(code) === 0),
    Effect.orElseSucceed(() => false),
  );

/** A session and what it's a subagent of, up to the top; undefined when OpenCode can't say. */
const chainOf = (oc: OpenCode["Service"], session: string) =>
  Effect.gen(function* () {
    const chain = [session];
    let at = session;

    while (true) {
      const { parentID } = yield* oc.get(at);

      if (
        parentID === undefined ||
        parentID === null ||
        chain.includes(parentID)
      )
        return chain;

      at = parentID;
      chain.push(at);
    }
  }).pipe(Effect.orElseSucceed(() => undefined));

/** One side of `endedOf`, asking OpenCode only about one the server says has ended. */
const sideOf = (
  oc: OpenCode["Service"],
  active: ReadonlySet<string>,
  session: string,
  ended: DateTime.Utc | undefined,
) =>
  Effect.gen(function* () {
    if (ended === undefined)
      return { endedAt: undefined, changedAt: undefined };

    const endedAt = DateTime.toEpochMillis(ended);

    const changedAt = active.has(session)
      ? Number.POSITIVE_INFINITY
      : yield* oc.get(session).pipe(
          Effect.map(({ time }) => time.updated ?? time.created),
          Effect.orElseSucceed(() => undefined),
        );

    return { endedAt, changedAt };
  });

/** The InvocationID under a name now; undefined when systemd can't say. */
const invocationOf = (unit: string) =>
  shown([unit]).pipe(
    Effect.map((found) => found.get(unit)?.get("InvocationID")),
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => undefined),
  );

/** When a chain's agents ended, by what the server and OpenCode say now; undefined unless all have. */
const chainEnded = (
  oc: OpenCode["Service"],
  chain: ReadonlyArray<string>,
  agents: ReadonlyMap<string, LeftAnswer["agents"][number]>,
) =>
  Effect.gen(function* () {
    const active = new Set(yield* oc.active());

    return endedOf(
      yield* Effect.forEach(chain, (id) =>
        sideOf(oc, active, id, agents.get(id)?.endedAt),
      ),
    );
  });

const startedAll = (
  chain: ReadonlyArray<string>,
  agents: ReadonlyMap<string, LeftAnswer["agents"][number]>,
) => chain.every((id) => agents.get(id)?.started === true);

const agentsOf = (answer: LeftAnswer) =>
  new Map<string, LeftAnswer["agents"][number]>(
    answer.agents.map((agent) => [agent.session, agent]),
  );

/** Adds each agent's group not yet watched to what is. */
const watch = (
  oc: OpenCode["Service"],
  found: ReadonlyArray<Group>,
  tracked: Map<string, Kept>,
) =>
  Effect.gen(function* () {
    const strangers = found.filter(
      (group) => group.invocation !== undefined && !tracked.has(group.unit),
    );

    // A browser is only ever an agent's through an agent's group
    if (strangers.length === 0 || !found.some((group) => !group.browser))
      return;

    const { commands } = yield* running(oc);

    const owners = yield* ownersOf(
      found,
      commands,
      new Map(
        [...tracked].map(([unit, kept]) => [
          unit,
          { session: kept.session, persistent: kept.persistent },
        ]),
      ),
    );

    for (const group of strangers) {
      const owner = owners.get(group.unit);

      if (owner === undefined || group.invocation === undefined) continue;

      const chain = yield* chainOf(oc, owner.session);

      if (chain === undefined) continue;

      const output = owner.command?.output;
      const text = owner.command?.text;

      tracked.set(group.unit, {
        invocation: group.invocation,
        session: owner.session,
        chain,
        directory: group.directory,
        ...(text !== undefined && { command: short(text) }),
        ...(output !== undefined && { output }),
        ...(owner.persistent !== undefined && {
          persistent: owner.persistent,
        }),
        samples: [],
        told: [],
      });
    }
  });

/** A look and a stop both rewrite the state, one at a time. */
const lock = Semaphore.makeUnsafe(1);

/** A second stop of a unit waits for the first, then finds it gone. */
const stops = new Map<string, Semaphore.Semaphore>();

const stopping = (unit: string) => {
  const one = stops.get(unit) ?? Semaphore.makeUnsafe(1);

  stops.set(unit, one);

  return one;
};

/** One look at the groups in a slice: whose they are, and what's done with those an ended agent left. */
export const look = (at: Slices) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const oc = yield* OpenCode;
    const sessions = yield* Sessions.Service;
    const { machine } = yield* Identity;
    const state = yield* readState;
    const found = yield* groups(at);
    const now = yield* Clock.currentTimeMillis;
    const tracked = new Map<string, Kept>(Object.entries(state.groups));

    const reports = state.reports.flatMap((report) =>
      Option.toArray(decodeReport(report)),
    );

    let strays: ReadonlyArray<string> = state.strays;

    const save = () =>
      writeState({ groups: Object.fromEntries(tracked), reports, strays });

    /** What's said of one: its memory now where given, else the most it held. */
    const report = (
      unit: string,
      kept: Kept,
      outcome: LeftOutcome,
      why?: string,
    ): Kept => {
      if (kept.told.includes(outcome)) return kept;

      reports.push(reportOf(unit, kept, outcome, why, kept.peak));

      return { ...kept, told: [...kept.told, outcome] };
    };

    const ended = (unit: string, kept: Kept) => {
      if (kept.termedAt !== undefined)
        report(unit, kept, "stopped", "It was idle and had nothing to lose.");
      else if (kept.left === true && kept.told.length === 0)
        report(unit, kept, "left", "It ended by itself.");

      tracked.delete(unit);
    };

    for (const [unit, kept] of tracked) {
      const group = found.find((each) => each.unit === unit);

      // Another unit under its name: the one watched has ended
      if (
        group?.invocation !== undefined &&
        kept.invocation !== undefined &&
        group.invocation !== kept.invocation
      )
        ended(unit, kept);
    }

    // What a version before paused or slowed is put back, once
    for (const [unit, before] of tracked) {
      const there = yield* fs.exists(before.directory);
      let kept = before;

      if (there && kept.paused === true) {
        if (!(yield* systemctl("thaw", unit))) continue;

        kept = report(
          unit,
          kept,
          "resumed",
          "Upkeep no longer pauses commands.",
        );
      }

      if (
        there &&
        kept.lowered === true &&
        !(yield* systemctl(
          "set-property",
          "--runtime",
          unit,
          "CPUWeight=",
          "IOWeight=",
        ))
      )
        continue;

      // Without its InvocationID nothing else of it is carried over
      if (kept.invocation === undefined) tracked.delete(unit);
      else tracked.set(unit, Struct.omit(kept, ["paused", "lowered"]));
    }

    // A version before kept no chain, and the server is asked about all of it
    for (const [unit, kept] of tracked) {
      if (kept.chain !== undefined) continue;

      const chain = yield* chainOf(oc, kept.session);

      if (chain !== undefined) tracked.set(unit, { ...kept, chain });
    }

    yield* watch(oc, found, tracked);

    // Headless browsers nothing says the owner of, not yet listed
    const unowned = (yield* Effect.forEach(
      found.filter(
        (group) =>
          group.browser &&
          !tracked.has(group.unit) &&
          !strays.includes(`${group.unit} ${group.invocation}`),
      ),
      (group) =>
        textOf(group, undefined).pipe(
          Effect.map((command) => ({ group, command })),
        ),
    )).filter(({ command }) => command.includes("--headless"));

    strays = strays.filter((key) =>
      found.some((each) => key === `${each.unit} ${each.invocation}`),
    );

    // Kept even when the server can't be asked
    yield* save();

    if (tracked.size === 0 && reports.length === 0 && unowned.length === 0)
      return;

    const answer = yield* sessions.leftOvers({
      machine,
      sessions: [
        ...new Set(
          [...tracked.values()].flatMap((kept) => kept.chain ?? [kept.session]),
        ),
      ].map((id) => decodeSession(id)),
      reports,
    });

    reports.length = 0;

    const { limits } = answer;

    // Only listed, once it's been there as long as an ended agent's would
    for (const { group, command } of unowned) {
      if (
        group.since === undefined ||
        now - group.since < limits.endedMinutes * 60_000
      )
        continue;

      strays = [...strays, `${group.unit} ${group.invocation}`];
      reports.push({
        group: group.unit,
        ...(group.invocation !== undefined && {
          invocation: group.invocation,
        }),
        outcome: "left",
        command,
        why: "Nothing says whose it is, so it's only listed.",
        ...(group.memory !== undefined && { memory: group.memory }),
      });
    }

    const agents = agentsOf(answer);

    const long: Array<{
      readonly unit: string;
      readonly ask: NonNullable<LeftOvers["long"]>[number];
    }> = [];

    const asks: Array<{ readonly unit: string; readonly ask: LeftReport }> = [];

    const window = Math.max(limits.idleMinutes, limits.busyMinutes) * 60_000;

    for (const [unit, before] of tracked) {
      const group = found.find(
        (each) => each.unit === unit && each.invocation === before.invocation,
      );

      let kept = before;

      if (group === undefined) {
        // Only one whose directory is gone has ended; else it wasn't read
        if (!(yield* fs.exists(kept.directory))) ended(unit, kept);

        continue;
      }

      const chain = kept.chain;

      // Only linked, or not known: the user's own, so nothing of it is read
      if (chain === undefined || !startedAll(chain, agents)) continue;

      if (kept.command === undefined)
        kept = { ...kept, command: yield* textOf(group, undefined) };

      const endedAt = yield* chainEnded(oc, chain, agents);

      if (endedAt === undefined) {
        // Asked of the agent at the top, and only while that one is at work
        const top = chain.at(-1) ?? kept.session;

        const processor =
          agents.get(top)?.endedAt !== undefined ||
          kept.asked === true ||
          kept.persistent === true ||
          group.browser
            ? undefined
            : yield* processorOf(group);

        if (
          processor !== undefined &&
          processor >= (limits.tellSeconds ?? 3600)
        )
          long.push({
            unit,
            ask: {
              session: decodeSession(top),
              ...(top !== kept.session && { of: decodeSession(kept.session) }),
              group: unit,
              ...(kept.invocation !== undefined && {
                invocation: kept.invocation,
              }),
              command: kept.command ?? unit,
              processor,
            },
          });

        tracked.set(unit, { ...kept, samples: [] });
        continue;
      }

      const facts = yield* factsOf(group, kept.output);

      const samples: Array<Sample> = [
        ...kept.samples,
        ...(facts.processor === undefined
          ? []
          : [[now, facts.processor] as const]),
      ];

      // The newest from before the longest window stays, to measure from
      const first = samples.findLastIndex(([each]) => each <= now - window);

      // Something since it was asked to stop: it starts over
      if (
        facts.writing === true ||
        facts.connected === true ||
        facts.driven === true
      )
        kept = Struct.omit(kept, ["termedAt"]);

      const holds =
        facts.writing !== false ||
        facts.connected !== false ||
        facts.driven !== false ||
        facts.processor === undefined;

      kept = {
        ...kept,
        left: true,
        ...(holds && { heldAt: now }),
        ...(facts.peak !== undefined && { peak: facts.peak }),
        samples: samples.slice(Math.max(0, first)),
      };

      const seen: Seen = {
        now,
        endedAt,
        persistent: kept.persistent,
        facts,
        samples: kept.samples,
        // This look's own are in the facts
        heldAt: before.heldAt,
        termedAt: kept.termedAt,
      };

      const verdict = judge(seen, limits);

      if (verdict.do === "leave")
        kept = report(unit, kept, "left", verdict.why);
      else if (verdict.do === "ask") {
        const why =
          verdict.why === "busy"
            ? `It has been working for ${limits.busyMinutes} minutes or more.`
            : "It's listening for others to connect, and has been idle.";

        if (!kept.told.includes("asked"))
          asks.push({
            unit,
            ask: reportOf(
              unit,
              kept,
              "asked",
              kept.persistent === undefined
                ? `${why} Whether it was started to go on after its agent can't be told.`
                : why,
              group.memory,
            ),
          });
      } else if (verdict.do === "stop" || verdict.do === "kill") {
        const holding = yield* still(at, oc, unit, kept, {
          seen,
          limits,
          chain,
          agents,
          want: verdict.do,
        });

        if (
          holding &&
          (yield* systemctl(
            "kill",
            `--signal=${verdict.do === "stop" ? "SIGTERM" : "SIGKILL"}`,
            unit,
          )) &&
          verdict.do === "stop"
        )
          kept = { ...kept, termedAt: now };
      }

      tracked.set(unit, kept);
    }

    yield* save();

    if (reports.length === 0 && long.length === 0 && asks.length === 0) return;

    // Now rather than in a minute: agents are asked by these
    const taken = yield* sessions.leftOvers({
      machine,
      sessions: [],
      reports,
      long: long.map(({ ask }) => ask),
      asks: asks.map(({ ask }) => ask),
    });

    reports.length = 0;

    // Only once they've been asked
    for (const { unit } of long) {
      const kept = tracked.get(unit);

      if (kept !== undefined) tracked.set(unit, { ...kept, asked: true });
    }

    // A server from before takes no asks, so they're sent again until it does
    for (const { unit } of taken.asks === true ? asks : []) {
      const kept = tracked.get(unit);

      if (kept !== undefined)
        tracked.set(unit, { ...kept, told: [...kept.told, "asked"] });
    }

    yield* save();
  }).pipe(lock.withPermits(1));

/** Read again right before a signal: all that allowed it, on the same unit. */
const still = (
  at: Slices,
  oc: OpenCode["Service"],
  unit: string,
  kept: Kept,
  asked: {
    readonly seen: Seen;
    readonly limits: LeftLimits;
    readonly chain: ReadonlyArray<string>;
    readonly agents: ReadonlyMap<string, LeftAnswer["agents"][number]>;
    readonly want: "stop" | "kill";
  },
) =>
  Effect.gen(function* () {
    const group = (yield* groups(at)).find(
      (each) => each.unit === unit && each.invocation === kept.invocation,
    );

    if (group === undefined) return false;

    const { commands } = yield* running(oc);
    const command = commandOf(unit, commands);

    if (
      command !== undefined &&
      (command.session !== kept.session || command.persistent === true)
    )
      return false;

    const endedAt = yield* chainEnded(oc, asked.chain, asked.agents);
    const facts = yield* factsOf(group, kept.output);
    const now = yield* Clock.currentTimeMillis;

    return (
      judge(
        {
          ...asked.seen,
          now,
          endedAt,
          facts,
          samples:
            facts.processor === undefined
              ? []
              : [...asked.seen.samples, [now, facts.processor]],
        },
        asked.limits,
      ).do === asked.want
    );
  }).pipe(Effect.orElseSucceed(() => false));

/** Whether nothing runs in a group any more. */
const emptied = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    return yield* fs.readFileString(`${directory}/cgroup.events`).pipe(
      Effect.map((events) => events.includes("populated 0")),
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed(true),
      ),
      Effect.orElseSucceed(() => false),
    );
  });

const emptiedWithin = (directory: string, seconds: number) =>
  emptied(directory).pipe(
    Effect.repeat({
      until: (done) => done,
      schedule: Schedule.spaced("500 millis"),
      times: seconds * 2,
    }),
  );

/** Whether a group may be stopped when asked to, and its first signal sent. */
const termed = (
  at: Slices,
  oc: OpenCode["Service"],
  unit: string,
  invocation: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const sessions = yield* Sessions.Service;
    const { machine } = yield* Identity;
    const state = yield* readState;
    const tracked = new Map<string, Kept>(Object.entries(state.groups));
    const found = yield* groups(at);
    const group = found.find((each) => each.unit === unit);
    const before = tracked.get(unit);

    if (group === undefined) {
      if (before === undefined)
        return {
          refused:
            "No command an agent left goes by that name on this machine.",
        };

      // One asked for again, its first answer lost on the way
      return before.invocation === invocation &&
        before.told.includes("stopped") &&
        (yield* emptied(before.directory))
        ? { gone: before }
        : { refused: "It has already ended." };
    }

    if (group.invocation !== invocation)
      return {
        refused: "Another command has taken that name since it was reported.",
      };

    // The look says the old one under its name has ended, and watches this
    if (before !== undefined && before.invocation !== invocation)
      return {
        refused:
          "Upkeep hasn't looked at that command yet. Ask again in a minute.",
      };

    // One that started since the last look isn't watched yet
    yield* watch(oc, found, tracked);

    const kept = tracked.get(unit);

    if (kept === undefined)
      return { refused: "Nothing says it's an agent's, so it isn't stopped." };

    const chain = kept.chain ?? (yield* chainOf(oc, kept.session));

    const agents = agentsOf(
      yield* sessions.leftOvers({
        machine,
        sessions: (chain ?? []).map((id) => decodeSession(id)),
        reports: [],
      }),
    );

    if (chain === undefined || !startedAll(chain, agents))
      return {
        refused:
          "Upkeep didn't start the agent it belongs to, so it's the user's.",
      };

    if ((yield* chainEnded(oc, chain, agents)) === undefined)
      return {
        refused:
          "Its agent, or one above it, is still at work or has been carried on.",
      };

    const command = commandOf(unit, (yield* running(oc)).commands);

    if (command !== undefined && command.session !== kept.session)
      return { refused: "Whose it is can't be told." };

    if ((yield* factsOf(group, kept.output)).supervises !== false)
      return {
        refused:
          "It holds what runs dev servers or terminals, or that couldn't be told.",
      };

    // Read while its processes are there to say
    const text = kept.command ?? (yield* textOf(group, undefined));

    if (!(yield* systemctl("kill", "--signal=SIGTERM", unit)))
      return { refused: "systemd didn't take the signal." };

    const named: Kept = {
      ...kept,
      command: text,
      // So no look asks about it, or says it ended by itself
      told: [...kept.told, "asked", "stopped"],
    };

    tracked.set(unit, named);

    yield* fs.makeDirectory((yield* Path.Path).dirname(yield* stateFile), {
      recursive: true,
    });
    yield* writeState({ ...state, groups: Object.fromEntries(tracked) });

    return { termed: named };
  });

/** Stops a command an ended agent left, when asked to: SIGTERM, then SIGKILL a minute later if it's still there. */
export const stopLeft = (
  oc: OpenCode["Service"],
  { group: unit, invocation }: WorkerStopLeft,
  at?: Slices,
) =>
  Effect.gen(function* () {
    const where = at ?? (yield* slices);

    if (where === undefined)
      return { refused: "This machine has no groups to stop commands by." };

    const claim = yield* lock.withPermits(1)(
      termed(where, oc, unit, invocation),
    );

    if ("refused" in claim) return claim;

    const kept = "gone" in claim ? claim.gone : claim.termed;

    const done = {
      command: kept.command ?? unit,
      session: decodeSession(kept.session),
    };

    if ("gone" in claim || (yield* emptiedWithin(kept.directory, 60)))
      return done;

    // Its name may be another's by now
    if ((yield* invocationOf(unit)) !== kept.invocation) return done;

    yield* systemctl("kill", "--signal=SIGKILL", unit);

    return (yield* emptiedWithin(kept.directory, 15))
      ? { ...done, forced: true }
      : { refused: "It's still there after being forced." };
  }).pipe(stopping(unit).withPermits(1));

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

/** Each group's owner, of those with one known: by its own command or description, and for a browser by its parent. */
export const ownersOf = (
  found: ReadonlyArray<Group>,
  commands: ReadonlyArray<Command>,
  /** Owners already known by unit, which OpenCode may have forgotten. */
  known: ReadonlyMap<string, Owner> = new Map(),
) =>
  Effect.gen(function* () {
    const owners = new Map<string, Owner>();
    const byProcess = new Map<number, Owner>();

    for (const group of found) {
      if (group.browser) continue;

      const owner = known.get(group.unit) ?? ownerOf(group, commands);

      if (owner === undefined) continue;

      owners.set(group.unit, owner);

      for (const pid of group.pids) byProcess.set(pid, owner);
    }

    for (const group of found) {
      if (!group.browser) continue;

      const owner =
        known.get(group.unit) ?? (yield* parentOwner(group, byProcess));

      // Its parent's command is what it was started by, not the browser itself
      if (owner !== undefined)
        owners.set(group.unit, {
          session: owner.session,
          persistent: owner.persistent,
        });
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
        ...(group.invocation !== undefined && {
          invocation: group.invocation,
        }),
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
