/**
 * The two deadlines of a machine that has lost the server, side by side since
 * one machine must have stopped before the other starts. The worker counts
 * from when it last heard from the server, the server from when it saw the
 * link drop, which is never earlier. The page tells of the server's from here
 * too, so it says the time the server acts on.
 */
import { DateTime } from "effect";
import type { Machine, Stopping } from "../machines/Schema.ts";

/** The server hands a session over once its machine has been away this long. */
export const handOverAfter = 5 * 60 * 1000;

/** How long after a machine says it's shutting down its sessions are handed over. */
export const shutDownWait = 60 * 1000;

/** How often the server looks for sessions to hand over. */
export const handOverEvery = 15 * 1000;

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
 * Since when a machine has been away as far as the server can say: never
 * before the server started, so one that was down hands nothing over by
 * itself.
 */
export const awayFrom = (
  awaySince: number | undefined,
  serverStarted: number,
): number => Math.max(awaySince ?? serverStarted, serverStarted);

/**
 * Since when a machine has been gone, to tell what a person said about it since
 * it left: a restart of the server doesn't move it. Its last word when that
 * was never recorded, as for one still connected when the server stopped.
 */
export const leftAt = (machine: Pick<Machine, "awaySince" | "lastSeen">) =>
  DateTime.toEpochMillis(machine.awaySince ?? machine.lastSeen);

/** A worker that hasn't heard from the server for this long stops the sessions that could be handed over. */
export const stopCutOffAfter = 4 * 60 * 1000;

/** How much earlier the worker always is. */
export const handOverMargin = 60 * 1000;
