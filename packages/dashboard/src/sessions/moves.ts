/**
 * What the page makes of the server's moves, as pure functions so they can be
 * property-tested: a change applied to the list, the open move holding a
 * session (its own, or one of the workers a coordinator's move carries), the
 * move a row's chip and the chat's banner say, and which machines are online.
 * A move is open while it's moving, waiting for its target or landed; the
 * server keeps one that ended for an hour, which is how long a failure shows.
 */
import type { MachineId, SessionId } from "@upkeep/api/ids";
import { awayComesBack, awayDoing } from "@upkeep/api/machines/away";
import type { Machine } from "@upkeep/api/machines/Schema";
import { type Move, moveEnded } from "@upkeep/api/moves/Schema";
import { DateTime } from "effect";
import { capitalised } from "./title.ts";

/** How long a failed move shows in the chat after it ended, as the server keeps it. */
export const failedFor = 60 * 60 * 1000;

/** Newest first, as `moves.list` has them. */
const newest = (a: Move, b: Move) =>
  b.createdAt - a.createdAt || a.id.localeCompare(b.id);

/** The list with a change applied: the move replaced when the change is no older than what's known, or added. */
export const applyMove = (
  moves: ReadonlyArray<Move>,
  move: Move,
): ReadonlyArray<Move> => {
  const known = moves.find((each) => each.id === move.id);

  if (known === undefined) return [...moves, move].toSorted(newest);

  if (known.updatedAt > move.updatedAt) return moves;

  return moves.map((each) => (each.id === move.id ? move : each));
};

/** The moves of a list that are still going on. */
export const openMoves = (moves: ReadonlyArray<Move>) =>
  moves.filter((move) => !moveEnded(move.state));

/** Whether a move carries a session: the one it was asked for, or a worker or subagent of the tree. */
const carries = (move: Move, session: SessionId) =>
  move.session === session || move.sessions.includes(session);

/** The open move that holds a session, if one does. */
export const holding = (
  moves: ReadonlyArray<Move>,
  session: SessionId,
): Move | undefined => openMoves(moves).find((move) => carries(move, session));

/** Each session an open move holds, with that move, for the rows. */
export const heldBy = (
  moves: ReadonlyArray<Move>,
): ReadonlyMap<SessionId, Move> => {
  const held = new Map<SessionId, Move>();

  for (const move of openMoves(moves))
    for (const session of [move.session, ...move.sessions])
      if (!held.has(session)) held.set(session, move);

  return held;
};

/**
 * What a session's chat says of its moves: the open one that holds it, or the
 * latest one if it failed within the hour and nothing has moved it since.
 */
export const latest = (
  moves: ReadonlyArray<Move>,
  session: SessionId,
  now: number,
): Move | undefined => {
  const open = holding(moves, session);

  if (open !== undefined) return open;

  const last = moves
    .filter((move) => carries(move, session))
    .toSorted(newest)
    .at(0);

  return last?.state === "failed" && now - last.updatedAt < failedFor
    ? last
    : undefined;
};

/** The machines that have a name, by id: the id shows for the rest. */
export type Names = ReadonlyMap<string, string>;

export const namesOf = (machines: ReadonlyArray<Machine>): Names =>
  new Map(
    machines.flatMap((machine) =>
      machine.name === undefined ? [] : [[machine.id, machine.name] as const],
    ),
  );

/** What a machine is called wherever the page names it: its name, else its id with the first letter capitalised. */
export const machineLabel = (names: Names, machine: string) =>
  names.get(machine) ?? capitalised(machine);

/** What the page knows of the machines: who is online, who a session can move to, and where a Herdr window can open. */
export interface Elsewhere {
  /** Whether the machines have been listed: before that nothing is known to be offline. */
  readonly known: boolean;
  readonly online: ReadonlySet<string>;
  /** The machines a session can move to, online or not. */
  readonly targets: ReadonlyArray<string>;
  /** The connected machines with a Herdr window to open in: `herdr-app` and `hc` both. */
  readonly desktops: ReadonlyArray<string>;
  readonly names: Names;
}

export const noWhere: Elsewhere = {
  known: false,
  online: new Set(),
  targets: [],
  desktops: [],
  names: new Map(),
};

/** Whether a machine is online, as far as is known: a machine isn't called offline before the list is there. */
export const isOnline = (where: Elsewhere, machine: string) =>
  !where.known || where.online.has(machine);

/** The machines with the one picked last first, the rest as they were; a last pick that isn't among them changes nothing. */
export const lastFirst = (
  machines: ReadonlyArray<string>,
  last: string | undefined,
): ReadonlyArray<string> =>
  last !== undefined && machines.includes(last)
    ? [last, ...machines.filter((machine) => machine !== last)]
    : machines;

/** Whether a machine can show a session in a Herdr window. */
const isDesktop = (machine: Machine) =>
  machine.connected &&
  machine.capabilities.tools.includes("herdr-app") &&
  machine.capabilities.tools.includes("hc");

export const elsewhereOf = (
  machines: ReadonlyArray<Machine>,
  targets: ReadonlyArray<MachineId>,
): Elsewhere => ({
  known: machines.length > 0,
  online: new Set(
    machines.flatMap((machine) => (machine.connected ? [machine.id] : [])),
  ),
  targets,
  desktops: machines
    .flatMap((machine) => (isDesktop(machine) ? [machine.id] : []))
    .toSorted((a, b) => a.localeCompare(b)),
  names: namesOf(machines),
});

/** What the chat says when the machine running its session can't be reached: the machine, what it is doing and since when, from the restart its worker announced as it drained. */
export const unreachableNote = (
  machine: Machine | undefined,
  names: Names,
  /** How a moment reads: the page's clock, so tests can fix it. */
  clock: (at: Date) => string,
): string => {
  if (machine === undefined)
    return "The machine running this session isn't reachable.";

  const name = machineLabel(names, machine.id);

  if (machine.connected)
    return `Couldn't read this session from ${name}. Trying again.`;

  const since = DateTime.toDate(machine.awaySince ?? machine.lastSeen);

  const doing = awayDoing(machine);

  if (doing === undefined)
    return `${name} hasn't been reachable since ${clock(since)}.`;

  return awayComesBack(machine)
    ? `${name} is ${doing} (since ${clock(since)}). Messages show again once it's back.`
    : `${name} was ${doing} (since ${clock(since)}).`;
};
