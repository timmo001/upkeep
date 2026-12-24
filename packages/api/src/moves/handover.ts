/**
 * The two deadlines of a machine that has lost the server, side by side since
 * one machine must have stopped before the other starts. The worker counts
 * from when it last heard from the server, the server from when it saw the
 * link drop, which is never earlier.
 */

/** The server hands a session over once its machine has been away this long. */
export const handOverAfter = 5 * 60 * 1000;

/** A worker that hasn't heard from the server for this long stops the sessions that could be handed over. */
export const stopCutOffAfter = 4 * 60 * 1000;

/** How much earlier the worker always is. */
export const handOverMargin = 60 * 1000;
