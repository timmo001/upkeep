/**
 * Pure: what a machine's readings say about it. `full` once memory or swap has
 * been over its limit, something has waited for a processor that's at least
 * half used, or OpenCode has been slow to answer, past its limit for 30
 * seconds, and at once when memory or swap is past the stressed limit too;
 * `stressed`
 * once memory has been short for 60 seconds, which a busy processor alone
 * never is. A machine stays stressed until no stressed limit has been met for
 * 60 seconds, and full until it has been well under for 30 seconds. While
 * someone is at a machine that has limits of its own for that, those say when
 * it's full.
 * Apart from the state, a connected machine is held back on its battery, with
 * a game or full-screen app up, short of free disk, or once its reports stop.
 * Times are milliseconds by the server's clock, as the machines' own may
 * disagree.
 */
import { type LoadLimits, resolveLoadLimits } from "@upkeep/api/infra/Schema";
import type { MachineId } from "@upkeep/api/ids";
import {
  type LoadCause,
  type LoadState,
  type Machine,
  type MachineHold,
  type MachineLoad,
  type Usage,
  waitingCountsFrom,
} from "@upkeep/api/machines/Schema";

export interface Verdict {
  readonly state: LoadState;
  readonly since: number;
  readonly cause?: LoadCause;
  /** Since when a reading has been over the stressed limits without a break. */
  readonly stressedFrom?: number;
  /** Since when memory has been over its full limit without a break. */
  readonly memoryFrom?: number;
  /** Since when swap has been over its full limit without a break. */
  readonly swapFrom?: number;
  /** Since when processor waiting has been at or over its limit without a break. */
  readonly waitingFrom?: number;
  /** Since when OpenCode's answer time has been at or over its limit without a break. */
  readonly slowFrom?: number;
  /** Since when a stressed machine has met no stressed limit. */
  readonly easedFrom?: number;
  /** Since when a full or stressed machine has been calm enough to clear. */
  readonly calmFrom?: number;
}

/** How long a stressed limit has to hold, or go unmet, to change what a machine is. */
export const holdFor = 60_000;

/** How long anything has to last before a machine is full, and how long it has to be well under to clear. */
export const fullAfter = 30_000;

/** A reading older than this says nothing. */
export const staleAfter = 60_000;

/** A machine that was reporting and hasn't for this long is held back: two missed reports, and 5 seconds. */
export const silentAfter = 35_000;

// A worker that sends no processor waiting is judged by how many times its
// threads the 5 minute load reaches. Goes once every machine has updated.
const loadMultiple = 1.5;
const inUseLoadMultiple = 0.8;

const percent = ({ used, total }: Usage) =>
  total === 0 ? 0 : (used * 100) / total;

/**
 * How much of the time something waits for the processor. None while most of it
 * is idle: a cap on what agents may use keeps their commands waiting however
 * much is free.
 */
const waitingIn = ({ processor, processorWaiting }: MachineLoad) =>
  processorWaiting !== undefined &&
  processor !== undefined &&
  processor < waitingCountsFrom
    ? 0
    : processorWaiting;

type Resolved = ReturnType<typeof resolveLoadLimits>;

/** Past these, one of memory or swap is nearly full and enough on its own. */
const alone = ({ stressed }: Resolved) => ({
  memory: Math.min(100, stressed.memory + 7),
  swap: Math.min(100, stressed.swap + 15),
});

/** What says a machine is full as `reading` finds it: in use with limits of its own for that, or not. */
const fullLimits = (reading: MachineLoad, limits: Resolved) => {
  const used = reading.inUse === true ? limits.inUse : undefined;

  return {
    memory: used?.memory ?? limits.full.memory,
    swap: limits.full.swap,
    processorWaiting: used?.processorWaiting ?? limits.processorWaiting,
    loadMultiple: used === undefined ? loadMultiple : inUseLoadMultiple,
    opencodeAnswerMs: limits.opencodeAnswerSeconds * 1000,
  };
};

type FullLimits = ReturnType<typeof fullLimits>;

/**
 * The first of what's past its limit and counts: memory or swap that has lasted,
 * or is past the stressed limit too, processor waiting or a slow OpenCode that
 * has lasted, and an older worker's load at once.
 */
const fullBy = (
  reading: MachineLoad,
  limits: FullLimits,
  counts: {
    readonly memory: boolean;
    readonly swap: boolean;
    readonly waiting: boolean;
    readonly slow: boolean;
  },
): LoadCause | undefined => {
  if (percent(reading.memory) > limits.memory && counts.memory) return "memory";

  if (percent(reading.swap) > limits.swap && counts.swap) return "swap";

  if (
    reading.processorWaiting === undefined
      ? reading.loadAverage >= limits.loadMultiple * reading.threads
      : counts.waiting
  )
    return "processor";

  if (counts.slow) return "opencode";

  return undefined;
};

const stressedBy = (
  reading: MachineLoad,
  limits: Resolved,
): LoadCause | undefined => {
  const memory = percent(reading.memory);
  const swap = percent(reading.swap);

  if (memory > limits.stressed.memory && swap > limits.stressed.swap)
    return "memory";

  if (memory >= alone(limits).memory) return "memory";

  if (swap >= alone(limits).swap) return "swap";

  return undefined;
};

/** What stops a full or stressed machine counting as calm: memory 5 and swap 10 points under full, and waiting and OpenCode's answer under half their limits. */
const keptBy = (
  reading: MachineLoad,
  limits: FullLimits,
): LoadCause | undefined => {
  if (percent(reading.memory) >= limits.memory - 5) return "memory";

  if (percent(reading.swap) >= limits.swap - 10) return "swap";

  const waits = waitingIn(reading);

  if (
    waits === undefined
      ? reading.loadAverage >= (limits.loadMultiple - 0.4) * reading.threads
      : waits >= limits.processorWaiting / 2
  )
    return "processor";

  if (
    reading.opencodeAnswerMs !== undefined &&
    reading.opencodeAnswerMs >= limits.opencodeAnswerMs / 2
  )
    return "opencode";

  return undefined;
};

/** What the machine is held to as `reading` finds it: over these it's full. */
export const heldTo = (
  reading: MachineLoad,
  limits: LoadLimits,
  machine?: MachineId,
) => {
  const { memory, swap, processorWaiting } = fullLimits(
    reading,
    resolveLoadLimits(limits, machine),
  );

  return { memory, swap, processorWaiting };
};

/** How much of the processor is free, in percent; without a reading of it, what the load leaves. */
const idle = ({ processor, loadAverage, threads }: MachineLoad) =>
  100 -
  (processor ?? Math.min(100, (100 * loadAverage) / Math.max(1, threads)));

/** How far under full a reading is and how much processor is free, in points: more is more room for work. */
export const headroom = (
  reading: MachineLoad,
  limits: LoadLimits,
  machine?: MachineId,
) => {
  const full = fullLimits(reading, resolveLoadLimits(limits, machine));
  const waits = waitingIn(reading);

  return (
    idle(reading) +
    full.memory -
    percent(reading.memory) +
    0.5 * (full.swap - percent(reading.swap)) +
    (waits === undefined
      ? 20 *
        (full.loadMultiple - reading.loadAverage / Math.max(1, reading.threads))
      : full.processorWaiting - waits)
  );
};

/**
 * Why a machine takes nothing new, from its connection's latest report
 * however old. One that reports and hasn't yet on this connection, open since
 * `awaitedSince`, counts as silent until it has had as long as a silent one.
 */
export const holdOf = (
  reported: { readonly reading: MachineLoad; readonly at: number } | undefined,
  now: number,
  limits: LoadLimits,
  awaitedSince?: number,
  machine?: MachineId,
): MachineHold | undefined => {
  if (reported === undefined)
    return awaitedSince !== undefined && now - awaitedSince <= silentAfter
      ? "stale"
      : undefined;

  const { reading, at } = reported;
  const floor = resolveLoadLimits(limits, machine).minFreeDiskGb * 1024 ** 3;

  if (now - at > silentAfter) return "stale";

  if (reading.fullscreen === true) return "fullscreen";

  if (reading.pluggedIn === false) return "battery";

  if (reading.disk !== undefined && reading.disk.free < floor) return "disk";

  return undefined;
};

/** Whether unpinned work may go to it now. */
export const canTakeWork = (machine: Machine) =>
  machine.connected &&
  machine.hold === undefined &&
  machine.load?.state !== "full" &&
  machine.load?.state !== "stressed";

/**
 * Whether a run for this machine alone may go to it now. A full, stressed,
 * silent or low on disk one takes it, as its own update and clean-up are what
 * clear that; one on battery or full screen only what the user started.
 */
export const takesOwnRun = (machine: Machine, byHand: boolean) =>
  byHand || (machine.hold !== "battery" && machine.hold !== "fullscreen");

/** The verdict after `reading`, taken at `now`; `before` is left out when the last one is stale. */
export const judge = (
  before: Verdict | undefined,
  reading: MachineLoad,
  now: number,
  limits: LoadLimits,
  machine?: MachineId,
): Verdict => {
  const own = resolveLoadLimits(limits, machine);
  const stressed = stressedBy(reading, own);
  const busy = fullLimits(reading, own);

  const waits = waitingIn(reading);
  const waiting = waits !== undefined && waits >= busy.processorWaiting;

  const slow =
    reading.opencodeAnswerMs !== undefined &&
    reading.opencodeAnswerMs >= busy.opencodeAnswerMs;

  // Since when each has held without a break
  const held = {
    ...(stressed !== undefined && {
      stressedFrom: before?.stressedFrom ?? now,
    }),
    ...(percent(reading.memory) > busy.memory && {
      memoryFrom: before?.memoryFrom ?? now,
    }),
    ...(percent(reading.swap) > busy.swap && {
      swapFrom: before?.swapFrom ?? now,
    }),
    ...(waiting && { waitingFrom: before?.waitingFrom ?? now }),
    ...(slow && { slowFrom: before?.slowFrom ?? now }),
  };

  const lasted = (from: number | undefined) => now - (from ?? now) >= fullAfter;

  const state = before?.state ?? "calm";

  // A first stressed reading waits; a stressed machine starts its count again
  if (
    stressed !== undefined &&
    (state === "stressed" || now - (before?.stressedFrom ?? now) >= holdFor)
  )
    return {
      state: "stressed",
      since: state === "stressed" ? (before?.since ?? now) : now,
      cause: stressed,
      ...held,
    };

  const full = fullBy(reading, busy, {
    memory:
      lasted(held.memoryFrom) || percent(reading.memory) > own.stressed.memory,
    swap: lasted(held.swapFrom) || percent(reading.swap) > own.stressed.swap,
    waiting: lasted(held.waitingFrom),
    slow: lasted(held.slowFrom),
  });

  // A busy limit of 100 is never passed, so a calm machine keeps count too
  if (before === undefined || state === "calm")
    return full === undefined
      ? { state: "calm", since: before?.since ?? now, ...held }
      : { state: "full", since: now, cause: full, ...held };

  const kept = keptBy(reading, busy);
  const calmFrom = kept === undefined ? (before.calmFrom ?? now) : undefined;
  const calming = calmFrom === undefined ? {} : { calmFrom };
  const easedFrom = before.easedFrom ?? now;

  if (state === "stressed" && now - easedFrom < holdFor) {
    const {
      stressedFrom: _ended,
      memoryFrom: _filled,
      swapFrom: _swapped,
      waitingFrom: _waited,
      slowFrom: _slowed,
      calmFrom: _again,
      ...last
    } = before;

    return { ...last, easedFrom, ...held, ...calming };
  }

  if (calmFrom !== undefined && now - calmFrom >= fullAfter)
    return { state: "calm", since: now, ...held };

  const eased = state === "stressed";
  const cause = full ?? (eased ? kept : undefined) ?? before.cause;

  return {
    state: "full",
    since: eased ? now : before.since,
    ...(cause !== undefined && { cause }),
    ...held,
    ...calming,
  };
};

const tenth = (bytes: number) => Math.round(bytes / 1e8);

/**
 * What a page shows of the machines, rounded as it would be, so two lists that
 * look the same compare the same. A reading's time isn't shown.
 */
export const shown = (machines: ReadonlyArray<Machine>) =>
  JSON.stringify(
    machines.map(({ load, lastSeen: _lastSeen, ...machine }) => [
      machine,
      load === undefined
        ? null
        : [
            load.state,
            load.cause,
            load.limits?.memory,
            load.limits?.swap,
            load.limits?.processorWaiting,
            load.since,
            tenth(load.reading.memory.used),
            tenth(load.reading.memory.total),
            tenth(load.reading.swap.used),
            tenth(load.reading.swap.total),
            Math.round(load.reading.processor ?? -1),
            load.reading.loadAverage.toFixed(1),
            load.reading.threads,
            Math.round(load.reading.processorWaiting ?? -1),
            Math.round((load.reading.opencodeAnswerMs ?? -100) / 100),
            Math.round((load.reading.disk?.free ?? -1) / 1e9),
            load.reading.pluggedIn,
            load.reading.inUse,
            load.reading.fullscreen,
          ],
    ]),
  );
