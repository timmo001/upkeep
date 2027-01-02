/**
 * Where a run's step or a session goes, decided without I/O from the machines
 * as they stand: only a connected machine that takes this kind of work and
 * has the runner, every tool and the step is a candidate, and with a `prefer`
 * list only the machines on it, unless the request names one. A `wish` is a
 * candidate too, and comes first among those that can take it now. A named machine
 * takes it however loaded, and a run's step or agent even when it takes no
 * runs, as it already has the run. Otherwise one that's full, stressed or held back is
 * passed over, and so is one just given as many sessions as it has lanes (one
 * while someone is at a machine with limits of its own for that). A
 * machine at its limit on agents is passed over too, even when named, for
 * starts the limit holds. A Herdr runner prefers the `herdrHome` machine. Then
 * the most room under its limits and on its processor, with a machine that
 * reports its load before one that doesn't; the list's order decides between
 * those whose room is close. Between those that don't report, the list's order,
 * then the fewest sessions per lane and the most lanes. The lowest id settles a
 * tie, so the same inputs always give the same answer.
 */
import { defaultLoadLimits, type LoadLimits } from "@upkeep/api/infra/Schema";
import type { MachineId } from "@upkeep/api/ids";
import type { Machine, PlaceRequest } from "@upkeep/api/machines/Schema";
import { Data } from "effect";
import { canTakeWork, headroom } from "./load.ts";

export type Choice = Data.TaggedEnum<{
  Placed: { readonly machine: MachineId };
  /** Some machine can take it, though none now. */
  Busy: {};
  None: {};
}>;

export const Choice = Data.taggedEnum<Choice>();

const listed = (request: PlaceRequest) => request.prefer ?? [];

const accepts = (request: PlaceRequest, machine: Machine) =>
  machine.connected &&
  (request.machine === undefined
    ? request.wish === machine.id ||
      listed(request).length === 0 ||
      listed(request).includes(machine.id)
    : machine.id === request.machine) &&
  (request.kind === "run"
    ? request.machine !== undefined || machine.placement.takesRuns
    : machine.placement.takesSessions) &&
  (request.runner === undefined ||
    machine.capabilities.runners.includes(request.runner)) &&
  (request.tools ?? []).every((tool) =>
    machine.capabilities.tools.includes(tool),
  ) &&
  (request.takesHandovers !== true || machine.capabilities.handover === true) &&
  !(request.without ?? []).includes(machine.id) &&
  (request.step === undefined ||
    machine.capabilities.steps.length === 0 ||
    machine.capabilities.steps.includes(request.step));

const preferred = (request: PlaceRequest, machine: Machine) =>
  request.runner === "herdr" && machine.placement.herdrHome ? 0 : 1;

interface Counts {
  /** Each machine's live sessions. */
  readonly live: ReadonlyMap<MachineId, number>;
  /** The sessions each has just been given. */
  readonly reserved: ReadonlyMap<MachineId, number>;
  readonly limits: LoadLimits;
}

const sessions = (machine: Machine, { live, reserved }: Counts) =>
  (live.get(machine.id) ?? 0) + (reserved.get(machine.id) ?? 0);

const perLane = (machine: Machine, counts: Counts) =>
  sessions(machine, counts) / Math.max(1, machine.placement.lanes);

/** The room a session just given, or a run in hand, takes. */
const agentRoom = 15;

// A reading shows the sessions at work already, so only those just given count
const room = (machine: Machine, counts: Counts) =>
  machine.load === undefined
    ? undefined
    : headroom(machine.load.reading, counts.limits, machine.id) -
      agentRoom *
        ((counts.reserved.get(machine.id) ?? 0) + (machine.runs ?? 0));

/** More room first, and any reading before none. */
const byRoom = (a: number | undefined, b: number | undefined) =>
  a === undefined || b === undefined
    ? Number(a === undefined) - Number(b === undefined)
    : b - a;

const wished = (request: PlaceRequest, machine: Machine) =>
  request.wish === machine.id ? 0 : 1;

/** What comes before room: the wished machine, then Herdr's home. */
const ahead = (request: PlaceRequest) => (a: Machine, b: Machine) =>
  wished(request, a) - wished(request, b) ||
  preferred(request, a) - preferred(request, b);

/**
 * The one with the most room. The list's order decides between those close to
 * it, less than one session's room short.
 */
const pick = (
  request: PlaceRequest,
  open: ReadonlyArray<Machine>,
  counts: Counts,
) => {
  const first = ahead(request);
  const [lead] = open.toSorted(first);

  if (lead === undefined) return undefined;

  const most = Math.max(
    ...open.flatMap((machine) =>
      first(machine, lead) === 0 ? [room(machine, counts) ?? -Infinity] : [],
    ),
  );

  const short = (machine: Machine) =>
    most - (room(machine, counts) ?? -Infinity) < agentRoom ? 0 : 1;

  return open.toSorted(
    (a, b) =>
      first(a, b) ||
      short(a) - short(b) ||
      listed(request).indexOf(a.id) - listed(request).indexOf(b.id) ||
      byRoom(room(a, counts), room(b, counts)) ||
      (a.load === undefined ? perLane(a, counts) - perLane(b, counts) : 0) ||
      b.placement.lanes - a.placement.lanes ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )[0];
};

/** Whether someone is at it and it has tighter limits of its own for that. */
const heldForUse = (machine: Machine, { limits }: Counts) =>
  machine.load?.reading.inUse === true &&
  limits.machines?.[machine.id]?.inUse !== undefined;

/** Whether it may be given one more now: a burst of starts is spread before any reading shows it. */
const ready = (request: PlaceRequest, machine: Machine, counts: Counts) =>
  canTakeWork(machine) &&
  (request.kind !== "session" ||
    (counts.reserved.get(machine.id) ?? 0) <
      (heldForUse(machine, counts) ? 1 : Math.max(1, machine.placement.lanes)));

/** Whether it has as many agents at work as its limit allows; a run's agent has its lane instead. */
const full = (
  request: PlaceRequest,
  machine: Machine,
  atWork: ReadonlyMap<MachineId, number> | undefined,
) =>
  request.kind === "session" &&
  atWork !== undefined &&
  machine.placement.agents !== undefined &&
  (atWork.get(machine.id) ?? 0) >= machine.placement.agents;

/** The machines that would take it, when every one of them is at its limit on agents; otherwise none. */
export const fullFor = (
  request: PlaceRequest,
  machines: ReadonlyArray<Machine>,
  atWork: ReadonlyMap<MachineId, number>,
): ReadonlyArray<Machine> => {
  const capable = machines.filter((machine) => accepts(request, machine));

  return capable.every((machine) => full(request, machine, atWork))
    ? capable
    : [];
};

export const placeWithReason = (
  request: PlaceRequest,
  machines: ReadonlyArray<Machine>,
  live: ReadonlyMap<MachineId, number> = new Map(),
  reserved: ReadonlyMap<MachineId, number> = new Map(),
  limits: LoadLimits = defaultLoadLimits,
  /** Given, a machine at its limit on agents takes no more, named or not. */
  atWork?: ReadonlyMap<MachineId, number>,
): Choice => {
  const counts = { live, reserved, limits };
  const capable = machines.filter((machine) => accepts(request, machine));
  const under = capable.filter((machine) => !full(request, machine, atWork));

  const open =
    request.machine === undefined
      ? under.filter((machine) => ready(request, machine, counts))
      : under;

  const chosen = pick(request, open, counts);

  if (chosen !== undefined) return Choice.Placed({ machine: chosen.id });

  return capable.length === 0 ? Choice.None() : Choice.Busy();
};

export const place = (
  ...input: Parameters<typeof placeWithReason>
): MachineId | undefined => {
  const choice = placeWithReason(...input);

  return Choice.$is("Placed")(choice) ? choice.machine : undefined;
};
