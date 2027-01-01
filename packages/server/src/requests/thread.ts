/**
 * Which thread a caller's words go in. A light token's is its own, as a
 * `home-assistant` one's is, and so is what's spoken to a speaker. The user's
 * own pages share one, so a message sent from the laptop shows on the phone,
 * whichever token each device has.
 */
import type { Caller } from "@upkeep/api/infra/Schema";

/** The user's thread; a token's own thread is its `tok_` id. */
export const userThread = "owner";

export const threadFor = (caller: Caller, spoken = false) =>
  caller.scope === "light" || caller.scope === "home-assistant" || spoken
    ? caller.token
    : userThread;

/**
 * Which thread a caller's upload is kept in until something takes it. A
 * plugin's and a worker's are their own: they aren't the user's yet.
 */
export const uploadThread = (caller: Caller) =>
  caller.scope === "plugin" || caller.scope === "worker"
    ? caller.token
    : threadFor(caller);
