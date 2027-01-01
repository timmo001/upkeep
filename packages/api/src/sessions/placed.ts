/** The words for a start that named one machine and was placed some other way. */
import type { MachineId } from "../ids.ts";
import type { Wished } from "./Schema.ts";

type Names = (machine: MachineId) => string;

/** The answer to whoever asked: `Started on Laptop: Station is full`. */
export const startedElsewhereText = (
  wished: Wished,
  machine: MachineId,
  name: Names,
) => `Started on ${name(machine)}: ${name(wished.machine)} ${wished.why}`;

/** For the agent's view. */
export const wishedText = (wished: Wished, machine: MachineId, name: Names) =>
  `On ${name(machine)}. ${name(wished.machine)} was asked for, but ${wished.why}.`;

/** For the asked machine's card, from where each of its starts went instead. */
export const wentElsewhereText = (
  to: ReadonlyArray<MachineId>,
  name: Names,
) => {
  const counts = new Map<MachineId, number>();

  for (const each of to) counts.set(each, (counts.get(each) ?? 0) + 1);

  const [first, ...rest] = [...counts].toSorted((a, b) => b[1] - a[1]);

  if (first === undefined) return undefined;

  const parts = [
    `${first[1]} ${first[1] === 1 ? "start" : "starts"} went to ${name(first[0])}`,
    ...rest.map(([machine, count]) => `${count} to ${name(machine)}`),
  ];

  const last = parts.pop() ?? "";

  return `${parts.length === 0 ? last : `${parts.join(", ")} and ${last}`} in the last hour.`;
};
