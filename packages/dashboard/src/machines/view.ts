/**
 * Pure: how a machine is said, for the Machines card, its popover, the strip
 * and Settings. The server decides whether it's calm, full or stressed, and
 * whether it holds a machine back; this only orders them and puts words and
 * tones to it.
 */
import {
  type Load,
  type Machine,
  type MachineHold,
  type Usage,
  waitingCountsFrom,
} from "@upkeep/api/machines/Schema";
import { DateTime } from "effect";

/** Where a machine sorts. One with no reading counts as calm, and a held one as busy. */
export type Standing = "stressed" | "busy" | "calm" | "off";

const ranks: Record<Standing, number> = {
  stressed: 0,
  busy: 1,
  calm: 2,
  off: 3,
};

const holds: Record<
  MachineHold,
  { readonly row: string; readonly state: string; readonly reason: string }
> = {
  fullscreen: {
    row: "Full screen",
    state: "Full screen",
    reason: "A game or full-screen app is open, so nothing new goes here.",
  },
  battery: {
    row: "On battery",
    state: "On battery",
    reason: "Running on battery, so nothing new goes here.",
  },
  disk: {
    row: "Low disk",
    state: "Low disk",
    reason: "Free disk space is below the limit, so nothing new goes here.",
  },
  stale: {
    row: "No reading",
    state: "No reading",
    reason: "Load readings stopped, so nothing new goes here.",
  },
};

/** Why it's held back, unless there's worse to say: it's off or stressed. */
const holdOf = ({ connected, load, hold }: Machine) =>
  connected && load?.state !== "stressed" && hold !== undefined
    ? holds[hold]
    : undefined;

/** The reading to draw: none while it's off, or held because the readings stopped and what's left is old. */
export const drawnLoad = (machine: Machine) =>
  machine.connected && holdOf(machine) !== holds.stale
    ? machine.load
    : undefined;

export const standingOf = (machine: Machine): Standing => {
  if (!machine.connected) return "off";

  if (machine.load?.state === "stressed") return "stressed";

  return machine.hold !== undefined || machine.load?.state === "full"
    ? "busy"
    : "calm";
};

/** Someone is at it and nothing else is wrong: its limits are tighter, which only a chip says. */
export const inUseNow = ({ connected, load, hold }: Machine) =>
  connected &&
  hold === undefined &&
  load?.state === "calm" &&
  load.reading.inUse === true;

export const nameOf = (machine: Machine) => machine.name ?? machine.id;

/** Stressed first, then busy, calm and off, each by name so rows stay put as numbers move. */
export const ordered = (machines: ReadonlyArray<Machine>) =>
  machines.toSorted(
    (a, b) =>
      ranks[standingOf(a)] - ranks[standingOf(b)] ||
      nameOf(a).localeCompare(nameOf(b)),
  );

export const stateWord = (machine: Machine) => {
  const standing = standingOf(machine);

  if (standing === "off") return "Off";

  const held = holdOf(machine);

  if (held !== undefined) return held.state;

  if (machine.load === undefined) return "Connected";

  return { stressed: "Stressed", busy: "Busy", calm: "Calm" }[standing];
};

export const toneOf = (machine: Machine) =>
  (
    ({
      stressed: "danger",
      busy: "warning",
      calm: "success",
      off: "neutral",
    }) as const
  )[standingOf(machine)];

export const percent = ({ used, total }: Usage) =>
  total === 0 ? 0 : Math.round((used * 100) / total);

/** A machine's one line: what's short when stressed, what holds it back, and otherwise how it is. */
export const rowWords = (machine: Machine) => {
  const { load } = machine;

  if (!machine.connected) return "Off";

  const held = holdOf(machine);

  if (held !== undefined) return held.row;

  if (load === undefined) return "Connected";

  if (load.state === "full") return "Busy";

  const { memory, swap, processor } = load.reading;

  if (load.state === "stressed")
    return swap.total === 0
      ? `Memory ${percent(memory)}%`
      : `Memory ${percent(memory)}%, swap ${percent(swap)}%`;

  return processor === undefined
    ? `Memory ${percent(memory)}%`
    : `Memory ${percent(memory)}% · CPU ${Math.round(processor)}%`;
};

const counted = (count: number, one: string) =>
  `${count} ${one}${count === 1 ? "" : "s"}`;

/** `9 agents · 2 runs`, of what Upkeep has on it. */
export const workWords = ({ agents, runs }: Machine) =>
  [
    ...(agents === undefined ? [] : [counted(agents, "agent")]),
    ...(runs === undefined ? [] : [counted(runs, "run")]),
  ].join(" · ");

export const forHowLong = (since: number, now: number) => {
  const minutes = Math.floor((now - since) / 60_000);

  if (minutes < 1) return "for less than a minute";

  if (minutes < 60) return `for ${counted(minutes, "minute")}`;

  const hours = Math.floor(minutes / 60);

  return hours < 48
    ? `for ${counted(hours, "hour")}`
    : `for ${counted(Math.floor(hours / 24), "day")}`;
};

/** OpenCode's answer time, as `0.4 s`. */
export const answerTime = (milliseconds: number) =>
  `${milliseconds < 50 ? "under 0.1" : (milliseconds / 1000).toFixed(1)} s`;

/** Processor pressure, as a share of the time. */
export const waitingShare = (processorWaiting: number) =>
  `${Math.round(processorWaiting)}% of the time`;

// Only picks the words: a stressed machine's cause names one of memory and swap, and often both are short
const swapAlsoShort = 75;

const lead = ({ state, cause, reading }: Load, working: boolean) => {
  // Processor pressure also counts what's held at its cap, so a busy machine
  // with Upkeep's work on it isn't called slow
  if (cause === "processor" && state === "full" && working)
    return "Agents and runs already use all the processor they may have here";

  // A worker that sends no processor waiting is judged by its load
  if (cause === "processor")
    return reading.processorWaiting === undefined
      ? "More is waiting on the processor than it can run"
      : `Programs wait for the processor ${waitingShare(reading.processorWaiting)}`;

  // A machine stays busy a while after OpenCode stops answering
  if (cause === "opencode")
    return reading.opencodeAnswerMs === undefined
      ? "OpenCode was slow to answer"
      : `OpenCode answers in ${answerTime(reading.opencodeAnswerMs)}`;

  if (state === "full")
    return cause === "swap" ? "Swap is filling up" : "Memory is filling up";

  if (cause === "swap") return "Swap is nearly full";

  return percent(reading.swap) >= swapAlsoShort
    ? "Memory and swap are nearly full"
    : "Memory is nearly full";
};

/** How much the processor is waited for against what it's held to; nothing for a worker that doesn't say. */
export const waitingLimitWords = ({ reading, limits }: Load) => {
  const { processor, processorWaiting } = reading;

  if (processorWaiting === undefined || limits === undefined) return undefined;

  const ignored =
    processorWaiting >= limits.processorWaiting &&
    processor !== undefined &&
    processor < waitingCountsFrom;

  return `Processor waiting ${Math.round(processorWaiting)}%, ${
    ignored
      ? `not counted under ${waitingCountsFrom}% CPU`
      : `busy over ${limits.processorWaiting}%`
  }`;
};

/** Why it's stressed, busy or held back, and for how long when it's its load, in one sentence; nothing while calm or off. */
export const reason = (machine: Machine, now: number) => {
  const { load } = machine;
  const held = holdOf(machine);

  if (held !== undefined) return held.reason;

  if (!machine.connected || load === undefined || load.state === "calm")
    return undefined;

  const working = (machine.agents ?? 0) + (machine.runs ?? 0) > 0;

  return `${lead(load, working)}, ${forHowLong(DateTime.toEpochMillis(load.since), now)}.`;
};

/** `3 agents waiting for a machine`, or nothing while none are. */
export const waitingWords = (count: number) =>
  count === 0 ? undefined : `${counted(count, "agent")} waiting for a machine`;

/** Bytes as `27.3` or `32`, in GB. */
export const gigabytes = (bytes: number) =>
  (bytes / 1024 ** 3).toFixed(1).replace(/\.0$/, "");

export const usageWords = ({ used, total }: Usage) =>
  `${gigabytes(used)} / ${gigabytes(total)} GB`;
