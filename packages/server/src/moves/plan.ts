/**
 * What Moves decides without touching anything, so it can be property-tested:
 * which sessions go with the one asked for, why a start is refused, whether a
 * move can still be cancelled, and which moves the list shows.
 */
import type { MachineId, SessionId } from "@upkeep/api/ids";
import type { Stopping } from "@upkeep/api/machines/Schema";
import { handOverAfter } from "@upkeep/api/moves/handover";
import { type Move, type MoveState, moveEnded } from "@upkeep/api/moves/Schema";

/** A machine's name as a sentence starts it: `station` is `Station`. */
export const capitalise = (machine: string) =>
  machine === ""
    ? machine
    : `${machine.slice(0, 1).toUpperCase()}${machine.slice(1)}`;

/** The part of a session row that decides who moves with whom. */
export interface Placed {
  readonly id: SessionId;
  readonly parent: SessionId | undefined;
  readonly machine: MachineId;
  readonly ended: boolean;
}

/**
 * The workers under `root` on `machine`: the live sessions it started, and
 * theirs, parents first. A worker on another machine stays where it is, and so
 * does everything under it.
 */
export const workersOf = (
  root: SessionId,
  sessions: ReadonlyArray<Placed>,
  machine: MachineId,
): ReadonlyArray<SessionId> => {
  const found: Array<SessionId> = [];
  const seen = new Set<SessionId>([root]);
  const queue: Array<SessionId> = [root];

  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const parent = next;

    for (const session of sessions) {
      if (
        session.parent !== parent ||
        session.ended ||
        session.machine !== machine ||
        seen.has(session.id)
      )
        continue;

      seen.add(session.id);
      found.push(session.id);
      queue.push(session.id);
    }
  }

  return found;
};

export interface StartFacts {
  readonly title: string;
  readonly from: MachineId;
  readonly to: MachineId;
  /** The machines a session can move to. */
  readonly targets: ReadonlyArray<MachineId>;
  readonly connected: ReadonlyArray<MachineId>;
  /** The move of this session that hasn't ended, if there is one. */
  readonly clash: Pick<Move, "to"> | undefined;
  /** The names machines are called by, for those that have one: the id, capitalised, says it for the rest. */
  readonly names?: ReadonlyMap<string, string>;
}

/** Why a start can't go ahead, or nothing when it can. The first reason found. */
export const startRefusal = (facts: StartFacts): string | undefined => {
  const label = (machine: string) =>
    facts.names?.get(machine) ?? capitalise(machine);

  if (facts.from === facts.to) return `It's already on ${label(facts.to)}`;

  if (!facts.targets.includes(facts.to))
    return `${label(facts.to)} isn't a machine sessions move to`;

  if (facts.clash !== undefined)
    return `${facts.title} is already moving to ${label(facts.clash.to)}`;

  if (!facts.connected.includes(facts.from))
    return `${label(facts.from)} is offline, so its sessions can't move until it's back`;

  return undefined;
};

/**
 * Why a move can't be cancelled, or nothing for one that waits. A move whose
 * new machine was asked to land has maybe made its copy there, so cancelling
 * it, even while it waits for that machine again, could leave two.
 */
export const cancelRefusal = (
  state: MoveState,
  landing = false,
): string | undefined => {
  switch (state) {
    case "waiting":
      return landing
        ? "That move has started landing, so it can't be cancelled"
        : undefined;
    case "moving":
      return "That move is landing now, so it can't be cancelled";
    case "landed":
      return "That move has landed, so it can't be cancelled";
    default:
      return `That move is already ${state}`;
  }
};

/** How long after a machine says it's shutting down its sessions are handed over. */
export const shutDownWait = 60 * 1000;

/** How often the server looks for sessions to hand over. */
export const handOverEvery = 15 * 1000;

/** How long a machine that refused a handover isn't asked again for that session. */
export const refusedWait = 10 * 60 * 1000;

/**
 * How long a machine must have been away before its sessions are handed over
 * by themselves. Never for a worker stopped by hand: nothing has stopped the
 * agents there.
 */
export const handOverWait = (
  reason: Stopping | undefined,
): number | undefined => {
  if (reason === "stopped") return undefined;

  return reason === "shutting-down" ? shutDownWait : handOverAfter;
};

/**
 * How long even someone asking must wait, so the old machine has stopped: none
 * when it said it's going for good, else as long as its worker takes to stop
 * by itself. A worker that's only restarting may leave its agents working.
 * Never for one stopped by hand, whose agents nothing has stopped.
 */
export const fenceWait = (reason: Stopping | undefined): number | undefined => {
  if (reason === "stopped") return undefined;

  return reason === "shutting-down" ? 0 : handOverAfter;
};

/**
 * Since when a machine has been away as far as this server can say: never
 * before the server started, so one that was down hands nothing over by
 * itself.
 */
export const awayFrom = (
  awaySince: number | undefined,
  serverStarted: number,
): number => Math.max(awaySince ?? serverStarted, serverStarted);

/**
 * The machines a handover may go to, in order: the coordinator's list without
 * the one that left, the coordinators' machine last. An empty list allows
 * any, which is `[]`; `undefined` is nowhere.
 */
export const handOverList = (
  list: ReadonlyArray<MachineId>,
  from: MachineId,
  home: MachineId | undefined,
): ReadonlyArray<MachineId> | undefined => {
  if (list.length === 0) return [];

  const others = list.filter((machine) => machine !== from);

  const ordered = [
    ...others.filter((machine) => machine !== home),
    ...others.filter((machine) => machine === home),
  ];

  return ordered.length === 0 ? undefined : ordered;
};

/** What a move's message adds when the old machine left files behind, so he knows to copy them: ". Left behind: .env, certs/a.pem", or nothing. */
export const leftBehindNote = (left: ReadonlyArray<string>): string =>
  left.length === 0 ? "" : `. Left behind: ${left.join(", ")}`;

/** How long an ended move stays in the list. */
export const shownFor = 60 * 60 * 1000;

/** The moves going on and those that ended in the last hour, newest first. */
export const visible = (
  moves: ReadonlyArray<Move>,
  now: number,
): ReadonlyArray<Move> =>
  moves
    .filter((move) => !moveEnded(move.state) || now - move.updatedAt < shownFor)
    .toSorted((a, b) => b.createdAt - a.createdAt);
