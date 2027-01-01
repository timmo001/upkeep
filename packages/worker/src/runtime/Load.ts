/**
 * The machine's load, read straight from `/proc` and `/sys` and reported to
 * the server every 15 seconds while the worker is connected. Whether someone
 * is at it comes from System Bridge's data files on this machine, left out
 * when they can't say. A system without `/proc` reports nothing. A failed
 * read or send is logged once and never touches runs or sessions, and a
 * server too old to take reports is asked once on each link.
 */
import type { MachineLoad } from "@upkeep/api/machines/Schema";
import * as Registration from "@upkeep/opencode-client/Registration";
import {
  Cause,
  Config,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";
// oxlint-disable-next-line timmo-effect/prefer-platform-services -- Effect's FileSystem has no statfs
import { statfs } from "node:fs/promises";
import { CheckoutsConfig, resolve } from "../checkouts/Config.ts";
import { AnswerTimes } from "./AnswerTimes.ts";
import { WorkerConfig } from "./Config.ts";
import { Hello, State } from "./Hello.ts";
import { ServerClient } from "./Server.ts";

const reportEvery = "15 seconds";

const field = (text: string, name: string) => {
  const found = new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(text);

  return found === null ? undefined : Number(found[1]) * 1024;
};

/** Memory and swap from `/proc/meminfo`; used memory is all that isn't available. */
export const meminfo = (text: string) => {
  const total = field(text, "MemTotal");
  const available = field(text, "MemAvailable");
  const swapTotal = field(text, "SwapTotal");
  const swapFree = field(text, "SwapFree");

  if (
    total === undefined ||
    available === undefined ||
    swapTotal === undefined ||
    swapFree === undefined
  )
    return undefined;

  return {
    memory: { used: total - available, total },
    swap: { used: swapTotal - swapFree, total: swapTotal },
  };
};

/** Processor time since boot, from `/proc/stat`, and how many threads it lists. */
export const stat = (text: string) => {
  const all = /^cpu\s+(.+)$/m.exec(text);
  const threads = text.match(/^cpu\d+ /gm)?.length ?? 0;

  if (all?.[1] === undefined || threads === 0) return undefined;

  // user nice system idle iowait irq softirq steal; guest time is already in user
  const times = all[1].trim().split(/\s+/).slice(0, 8).map(Number);
  const total = times.reduce((sum, each) => sum + each, 0);
  const idle = (times[3] ?? 0) + (times[4] ?? 0);

  return { busy: total - idle, total, threads };
};

/** The 5 minute load average, from `/proc/loadavg`. */
export const loadavg = (text: string) => {
  const five = Number(text.split(" ")[1]);

  return Number.isFinite(five) ? five : undefined;
};

/** `some avg60` from a `/proc/pressure` file. */
export const pressure = (text: string) => {
  const found = /^some .*\bavg60=([\d.]+)/m.exec(text);

  return found === null ? undefined : Number(found[1]);
};

/** A file's text, or nothing when it isn't there to read. */
const optional = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(file)).pipe(
    Effect.map((text) => text.trim()),
    Effect.orElseSucceed(() => undefined),
  );

/** System Bridge writes its system data every minute, so one older than this means it isn't running. */
const bridgeFresh = 3 * 60_000;

/** Seconds without input before nobody counts as at the machine. */
const idleAfter = 300;

const Flag = Schema.optionalKey(Schema.NullOr(Schema.Boolean));
const Text = Schema.optionalKey(Schema.NullOr(Schema.String));

const decodeSystem = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      updated: Schema.String,
      data: Schema.Struct({
        idle_time: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
        locked: Flag,
      }),
    }),
  ),
);

const decodeDesktop = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      // `null` where there's no graphical session
      data: Schema.NullOr(
        Schema.Struct({
          windows: Schema.optionalKey(
            Schema.NullOr(
              Schema.Array(
                Schema.Struct({
                  fullscreen: Flag,
                  minimised: Flag,
                  content_type: Text,
                  workspace: Text,
                  display: Text,
                }),
              ),
            ),
          ),
          workspaces: Schema.optionalKey(
            Schema.NullOr(
              Schema.Array(Schema.Struct({ id: Schema.String, active: Flag })),
            ),
          ),
        }),
      ),
    }),
  ),
);

/** Whether someone is at the machine, by System Bridge's `system.json` at `now`; nothing when it says nothing current. */
export const inUseFrom = (text: string, now: number): boolean | undefined => {
  const file = Option.getOrUndefined(decodeSystem(text));

  if (file === undefined) return undefined;

  const updated = Option.getOrUndefined(DateTime.make(file.updated));

  if (updated === undefined || now - updated.epochMilliseconds > bridgeFresh)
    return undefined;

  const { locked, idle_time: idle } = file.data;

  // Unknown idle time counts as nobody there
  return locked !== true && (idle ?? idleAfter) < idleAfter;
};

/** Outputs with no screen anyone looks at. */
const virtual = /^(HEADLESS-.*|AGENT(-.*)?|OVERLAY)$/;

/**
 * Whether a game or full-screen app is showing, by System Bridge's
 * `desktop.json`; nothing without a graphical session. The file is only
 * rewritten when the windows change, so its age says nothing.
 */
export const fullscreenFrom = (text: string): boolean | undefined => {
  const data = Option.getOrUndefined(decodeDesktop(text))?.data;

  if (data === undefined || data === null) return undefined;

  const workspaces = data.workspaces ?? [];

  const shown = new Set(
    workspaces.filter((each) => each.active === true).map((each) => each.id),
  );

  return (data.windows ?? []).some(
    (window) =>
      window.minimised !== true &&
      (window.fullscreen === true || window.content_type === "game") &&
      (workspaces.length === 0 || shown.has(window.workspace ?? "")) &&
      !virtual.test(window.display ?? ""),
  );
};

const bridgeData = Effect.gen(function* () {
  const set = yield* Config.String("XDG_DATA_HOME").pipe(
    Config.withDefault(""),
  );

  const data = set || `${yield* Config.String("HOME")}/.local/share`;

  return `${data}/system-bridge/v5/data`;
}).pipe(Effect.orElseSucceed(() => undefined));

/** `inUse` and `fullscreen` for a reading, both or neither. */
const presence = Effect.gen(function* () {
  const directory = yield* bridgeData;

  if (directory === undefined) return {};

  const system = yield* optional(`${directory}/system.json`);
  const desktop = yield* optional(`${directory}/desktop.json`);

  if (system === undefined || desktop === undefined) return {};

  const now = yield* DateTime.now;
  const inUse = inUseFrom(system, now.epochMilliseconds);
  const fullscreen = fullscreenFrom(desktop);

  return inUse === undefined || fullscreen === undefined
    ? {}
    : { inUse, fullscreen };
});

const supplies = "/sys/class/power_supply";

/** Whether it's on mains power, or nothing without a battery of its own: a mouse's isn't one. */
const pluggedIn = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const names = yield* fs
    .readDirectory(supplies)
    .pipe(Effect.orElseSucceed((): Array<string> => []));

  const found = yield* Effect.forEach(names, (name) =>
    Effect.all({
      type: optional(path.join(supplies, name, "type")),
      scope: optional(path.join(supplies, name, "scope")),
      online: optional(path.join(supplies, name, "online")),
      status: optional(path.join(supplies, name, "status")),
    }),
  );

  const batteries = found.filter(
    (each) => each.type === "Battery" && each.scope !== "Device",
  );

  if (batteries.length === 0) return undefined;

  const chargers = found.filter(
    (each) => each.type !== "Battery" && each.online !== undefined,
  );

  return chargers.length === 0
    ? batteries.every((each) => each.status !== "Discharging")
    : chargers.some((each) => each.online !== "0");
});

/** The disk `directory` is on, or will be once it's made. */
const diskOf = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let at = directory;

  while (at !== path.dirname(at)) {
    if (yield* fs.exists(at).pipe(Effect.orElseSucceed(() => false))) break;

    at = path.dirname(at);
  }

  return yield* Effect.tryPromise(() => statfs(at)).pipe(
    Effect.map((disk) => ({
      free: disk.bavail * disk.bsize,
      total: disk.blocks * disk.bsize,
    })),
    Effect.orElseSucceed(() => undefined),
  );
});

/**
 * Reads the load, `before` being the processor times of the last reading and
 * `answered` OpenCode's answer time. Nothing without `/proc`.
 */
export const read = Effect.fnUntraced(function* (
  worktrees: string,
  before: ReturnType<typeof stat>,
  answered: number | undefined,
) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists("/proc/meminfo"))) return undefined;

  const usage = meminfo(yield* fs.readFileString("/proc/meminfo"));
  const times = stat(yield* fs.readFileString("/proc/stat"));
  const average = loadavg(yield* fs.readFileString("/proc/loadavg"));

  if (usage === undefined || times === undefined || average === undefined)
    return yield* Effect.fail(new Error("/proc isn't laid out as expected"));

  const text = yield* optional("/proc/pressure/memory");
  const memoryPressure = text === undefined ? undefined : pressure(text);
  const waited = yield* optional("/proc/pressure/cpu");
  const processorWaiting = waited === undefined ? undefined : pressure(waited);
  const disk = yield* diskOf(worktrees);
  const power = yield* pluggedIn;
  const user = yield* presence;

  const service = yield* Registration.read.pipe(
    Effect.orElseSucceed(() => undefined),
  );

  const opencode =
    service === undefined
      ? undefined
      : `${service.id ?? ""}/${service.pid ?? ""}`;

  // A service that stopped without clearing its registration isn't running
  const running =
    service !== undefined &&
    (service.pid === undefined ||
      (yield* fs
        .exists(`/proc/${service.pid}`)
        .pipe(Effect.orElseSucceed(() => false))));

  const elapsed = before === undefined ? 0 : times.total - before.total;

  const processor =
    before === undefined || elapsed <= 0
      ? undefined
      : Math.max(
          0,
          Math.min(100, ((times.busy - before.busy) / elapsed) * 100),
        );

  const reading: MachineLoad = {
    at: yield* DateTime.now,
    ...usage,
    ...(processor !== undefined && { processor }),
    loadAverage: average,
    threads: times.threads,
    ...(memoryPressure !== undefined && { memoryPressure }),
    ...(processorWaiting !== undefined && { processorWaiting }),
    ...(running && answered !== undefined && { opencodeAnswerMs: answered }),
    ...(disk !== undefined && { disk }),
    ...(power !== undefined && { pluggedIn: power }),
    ...user,
    ...(opencode !== undefined && { opencode }),
  };

  return { reading, times };
});

/** Whether the server is from before it took reports. */
const tooOld = (cause: Cause.Cause<unknown>) =>
  cause.reasons
    .filter(Cause.isDieReason)
    .some((reason) => String(reason.defect).includes("Unknown request tag"));

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const client = yield* ServerClient;
    const hello = yield* Hello;
    const config = yield* WorkerConfig;
    const answers = yield* AnswerTimes;

    const failing = yield* Ref.make(false);
    const times = yield* Ref.make<ReturnType<typeof stat>>(undefined);

    const worktrees = yield* config.section("checkouts", CheckoutsConfig).pipe(
      Effect.flatMap(resolve),
      Effect.map((resolved) => resolved.worktrees),
      // Checkouts says what's wrong with its own config
      Effect.orElseSucceed(() => "/"),
    );

    /** Reads and sends one report; false once there's no point sending more. */
    const report = Effect.gen(function* () {
      const taken = yield* read(
        worktrees,
        yield* Ref.get(times),
        yield* answers.median,
      );

      if (taken === undefined) return false;

      yield* Ref.set(times, taken.times);
      yield* client["machines.reportLoad"](taken.reading);
      yield* Ref.set(failing, false);

      return true;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (Cause.hasInterruptsOnly(cause))
            return yield* Effect.failCause(cause);

          if (tooOld(cause)) {
            yield* Effect.logInfo(
              "The server takes no load reports yet, so none are sent",
            );

            return false;
          }

          if (!(yield* Ref.getAndSet(failing, true)))
            yield* Effect.logWarning(
              "Couldn't report this machine's load",
              cause,
            );

          return true;
        }),
      ),
    );

    const reporting = report.pipe(
      Effect.flatMap((more) =>
        more
          ? Effect.sleep(reportEvery).pipe(Effect.as(true))
          : Effect.succeed(false),
      ),
      Effect.repeat({ while: (more) => more }),
    );

    yield* SubscriptionRef.changes(hello.state).pipe(
      Stream.map(State.$is("Connected")),
      Stream.changes,
      Stream.switchMap((connected) =>
        connected ? Stream.fromEffect(reporting) : Stream.empty,
      ),
      Stream.runDrain,
      Effect.forkScoped,
    );
  }),
);
