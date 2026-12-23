/**
 * Where a run's step or a session goes, decided without I/O from the machines
 * as they stand: only a connected machine that takes this kind of work and
 * has the runner, every tool and the step is a candidate, and with a `prefer`
 * list only the machines on it, unless the request names one. A Herdr runner
 * prefers the `herdrHome` machine. Then the list's order; without one, the
 * fewest live sessions per lane, then the most lanes. The lowest id settles a
 * tie, so the same inputs always give the same answer.
 */
import type { MachineId } from "@upkeep/api/ids";
import type { Machine, PlaceRequest } from "@upkeep/api/machines/Schema";

const listed = (request: PlaceRequest) => request.prefer ?? [];

const accepts = (request: PlaceRequest, machine: Machine) =>
  machine.connected &&
  (request.machine === undefined
    ? listed(request).length === 0 || listed(request).includes(machine.id)
    : machine.id === request.machine) &&
  (request.kind === "run"
    ? machine.placement.takesRuns
    : machine.placement.takesSessions) &&
  (request.runner === undefined ||
    machine.capabilities.runners.includes(request.runner)) &&
  (request.tools ?? []).every((tool) =>
    machine.capabilities.tools.includes(tool),
  ) &&
  (request.step === undefined ||
    machine.capabilities.steps.length === 0 ||
    machine.capabilities.steps.includes(request.step));

const preferred = (request: PlaceRequest, machine: Machine) =>
  request.runner === "herdr" && machine.placement.herdrHome ? 0 : 1;

const load = (machine: Machine, live: ReadonlyMap<MachineId, number>) =>
  (live.get(machine.id) ?? 0) / Math.max(1, machine.placement.lanes);

const compare =
  (request: PlaceRequest, live: ReadonlyMap<MachineId, number>) =>
  (a: Machine, b: Machine): number =>
    preferred(request, a) - preferred(request, b) ||
    listed(request).indexOf(a.id) - listed(request).indexOf(b.id) ||
    load(a, live) - load(b, live) ||
    b.placement.lanes - a.placement.lanes ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const place = (
  request: PlaceRequest,
  machines: ReadonlyArray<Machine>,
  live: ReadonlyMap<MachineId, number> = new Map(),
): MachineId | undefined =>
  machines
    .filter((machine) => accepts(request, machine))
    .toSorted(compare(request, live))[0]?.id;
