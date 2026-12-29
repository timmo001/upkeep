/**
 * The picks on their way to the server, by session: what every view shows
 * until the session says the new model itself. Plain, so it can be read
 * without a page; `switch.ts` makes the picks.
 */
import type { SessionId } from "@upkeep/api/ids";
import type { Session } from "@upkeep/api/sessions/Schema";

const pending = new Map<SessionId, string>();

const watchers = new Set<() => void>();

/** Tells every view that what it shows of a model may have changed. */
export const modelsChanged = () => {
  for (const watcher of watchers) watcher();
};

/** Calls `watcher` when a pick is made, undone or settled, or a machine's models are read; returns what stops it. */
export const watchModels = (watcher: () => void) => {
  watchers.add(watcher);

  return () => void watchers.delete(watcher);
};

/** Shows `profile` as the session's model from now on. */
export const picked = (session: SessionId, profile: string) => {
  pending.set(session, profile);
  modelsChanged();
};

/** Takes a pick back, unless another has been made since. */
export const unpick = (session: SessionId, profile: string) => {
  if (pending.get(session) !== profile) return;

  pending.delete(session);
  modelsChanged();
};

/** The profile a session is on, a pick on its way included. */
export const modelOf = (session: Pick<Session, "id" | "profile">): string =>
  pending.get(session.id) ?? session.profile;

/** Forgets the pick once the session itself says it. */
export const settleModel = (session: Pick<Session, "id" | "profile">) =>
  unpick(session.id, session.profile);
