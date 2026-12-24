/**
 * Pure: what a machine's readings say about it. `full` as soon as memory, swap
 * or the 5 minute load passes its limit; `stressed` once memory has been short
 * for 60 seconds, which a busy processor alone never is. A machine stays
 * stressed until no stressed limit has been met for 60 seconds, and full until
 * it has been well under for 60 seconds. While someone is at the machine, the
 * tighter in-use limits say when it's full. Apart from the state, a connected
 * machine is held back on its battery, with a game or full-screen app up, short
 * of free disk, or once its reports stop. Times are milliseconds by the
 * server's clock, as the machines' own may disagree.
 */
import { type LoadLimits, resolveLoadLimits } from "@upkeep/api/infra/Schema";
import type {
  LoadCause,
  LoadState,
  Machine,
  MachineHold,
  MachineLoad,
  Usage,
} from "@upkeep/api/machines/Schema";

import { Struct } from "effect";

export interface Verdict {
  readonly state: LoadState;
  readonly since: number;
  readonly cause?: LoadCause;
  /** Since when a reading has been over the stressed limits without a break. */
  readonly stressedFrom?: number;
  /** Since when a stressed machine has met no stressed limit. */
  readonly easedFrom?: number;
  /** Since when a full or stressed machine has been calm enough to clear. */
  readonly calmFrom?: number;
}

/** How long a reading has to hold to change what a machine is. */
export const holdFor = 60_000;

/** A reading older than this says nothing. */
export const staleAfter = 60_000;

/** A machine that was reporting and hasn't for this long is held back: two missed reports, and 5 seconds. */
export const silentAfter = 35_000;

const percent = ({ used, total }: Usage) =>
  total === 0 ? 0 : (used * 100) / total;

/** Past these, one of memory or swap is nearly full and enough on its own. */
const alone = ({ stressed }: LoadLimits) => ({
  memory: Math.min(100, stressed.memory + 7),
  swap: Math.min(100, stressed.swap + 15),
});

const fullBy = (
  reading: MachineLoad,
  limits: LoadLimits,
): LoadCause | undefined => {
  if (percent(reading.memory) > limits.full.memory) return "memory";

  if (percent(reading.swap) > limits.full.swap) return "swap";

  if (reading.loadAverage >= limits.loadMultiple * reading.threads)
    return "processor";

  return undefined;
};

const stressedBy = (
  reading: MachineLoad,
  limits: LoadLimits,
): LoadCause | undefined => {
  const memory = percent(reading.memory);
  const swap = percent(reading.swap);

  if (memory > limits.stressed.memory && swap > limits.stressed.swap)
    return "memory";

  if (memory >= alone(limits).memory) return "memory";

  if (swap >= alone(limits).swap) return "swap";

  return undefined;
};

/** What stops a full or stressed machine counting as calm: memory 5 and swap 10 points under full, and the load 0.4 of the threads under. */
const keptBy = (
  reading: MachineLoad,
  limits: LoadLimits,
): LoadCause | undefined => {
  if (percent(reading.memory) >= limits.full.memory - 5) return "memory";

  if (percent(reading.swap) >= limits.full.swap - 10) return "swap";

  if (reading.loadAverage >= (limits.loadMultiple - 0.4) * reading.threads)
    return "processor";

  return undefined;
};

/** What says a machine is full as `reading` finds it: in use, or not. */
export const fullLimits = (reading: MachineLoad, limits: LoadLimits) => {
  if (reading.inUse !== true) return limits;

  const { inUse } = resolveLoadLimits(limits);

  return Struct.assign(limits, {
    full: { memory: inUse.memory, swap: limits.full.swap },
    loadMultiple: inUse.loadMultiple,
  });
};

/** How far under full a reading is, in points: more is more room for work. */
export const headroom = (reading: MachineLoad, limits: LoadLimits) => {
  const { full, loadMultiple } = fullLimits(reading, limits);

  return (
    full.memory -
    percent(reading.memory) +
    0.5 * (full.swap - percent(reading.swap)) +
    20 * (loadMultiple - reading.loadAverage / Math.max(1, reading.threads))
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
): MachineHold | undefined => {
  if (reported === undefined)
    return awaitedSince !== undefined && now - awaitedSince <= silentAfter
      ? "stale"
      : undefined;

  const { reading, at } = reported;
  const floor = resolveLoadLimits(limits).minFreeDiskGb * 1024 ** 3;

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
): Verdict => {
  const stressed = stressedBy(reading, limits);

  const held =
    stressed === undefined ? {} : { stressedFrom: before?.stressedFrom ?? now };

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

  const busy = fullLimits(reading, limits);
  const full = fullBy(reading, busy);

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
    const { stressedFrom: _ended, calmFrom: _again, ...last } = before;

    return { ...last, easedFrom, ...calming };
  }

  if (calmFrom !== undefined && now - calmFrom >= holdFor)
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
            load.since,
            tenth(load.reading.memory.used),
            tenth(load.reading.memory.total),
            tenth(load.reading.swap.used),
            tenth(load.reading.swap.total),
            Math.round(load.reading.processor ?? -1),
            load.reading.loadAverage.toFixed(1),
            load.reading.threads,
            Math.round((load.reading.disk?.free ?? -1) / 1e9),
            load.reading.pluggedIn,
            load.reading.inUse,
            load.reading.fullscreen,
          ],
    ]),
  );
