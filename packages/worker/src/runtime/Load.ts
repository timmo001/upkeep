/**
 * The machine's load, read straight from `/proc` and `/sys` and reported to
 * the server every 15 seconds while the worker is connected. A system without
 * `/proc` reports nothing. A failed read or send is logged once and never
 * touches runs or sessions, and a server too old to take reports is asked
 * once on each link.
 */
import type { MachineLoad } from "@upkeep/api/machines/Schema";
import {
  Cause,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Path,
  Ref,
  Stream,
  SubscriptionRef,
} from "effect";
// oxlint-disable-next-line timmo-effect/prefer-platform-services -- Effect's FileSystem has no statfs
import { statfs } from "node:fs/promises";
import { CheckoutsConfig, resolve } from "../checkouts/Config.ts";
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

/** `some avg60` from `/proc/pressure/memory`. */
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
 * Reads the load, `before` being the processor times of the last reading.
 * Nothing without `/proc`.
 */
export const read = Effect.fnUntraced(function* (
  worktrees: string,
  before: ReturnType<typeof stat>,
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
  const disk = yield* diskOf(worktrees);
  const power = yield* pluggedIn;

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
    ...(disk !== undefined && { disk }),
    ...(power !== undefined && { pluggedIn: power }),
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
      const taken = yield* read(worktrees, yield* Ref.get(times));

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
