/**
 * Where a run's step or a session goes, decided without I/O from the machines
 * as they stand: only a connected machine that takes this kind of work and
 * has the runner, every tool and the step is a candidate. A Herdr runner
 * prefers the `herdrHome` machine, then the machine with the most lanes, then
 * the lowest id, so the same inputs always give the same answer.
 */
import type { MachineId } from "@upkeep/api/ids";
import type { Machine, PlaceRequest } from "@upkeep/api/machines/Schema";

const accepts = (request: PlaceRequest, machine: Machine) =>
  machine.connected &&
  (request.machine === undefined || machine.id === request.machine) &&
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

const compare =
  (request: PlaceRequest) =>
  (a: Machine, b: Machine): number =>
    preferred(request, a) - preferred(request, b) ||
    b.placement.lanes - a.placement.lanes ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const place = (
  request: PlaceRequest,
  machines: ReadonlyArray<Machine>,
): MachineId | undefined =>
  machines
    .filter((machine) => accepts(request, machine))
    .toSorted(compare(request))[0]?.id;
