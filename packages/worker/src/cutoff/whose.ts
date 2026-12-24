/**
 * The question asked about a session before anything carries it on here: whose
 * is it now? And what's done with the local copy of one that's no longer this
 * machine's. Two copies of one agent never work at once, so no answer is "no".
 */
import { type MachineId, SessionId } from "@upkeep/api/ids";
import type { Session } from "@upkeep/api/sessions/Schema";
import type * as Sessions from "@upkeep/api/sessions/Service";
import type { OpenCode } from "@upkeep/opencode-client/Client";
import { Effect, Schema } from "effect";

export type Whose =
  /** This machine's to carry on. */
  | "ours"
  /** Another machine's, or ended. */
  | "gone"
  /** A move has it leaving: ask again. */
  | "leaving"
  /** A move is bringing it here: leave it to the move. */
  | "arriving"
  /** The server doesn't know it, so nothing else can have it. */
  | "unknown"
  /** It couldn't be asked: ask again. */
  | "cant";

const decodeSession = Schema.decodeUnknownSync(SessionId);

export const judge = (session: Session, machine: MachineId): Whose => {
  if (session.state === "ended") return "gone";

  if (session.movingTo === machine) return "arriving";

  if (session.movingTo !== undefined) return "leaving";

  return session.machine === machine ? "ours" : "gone";
};

export const whoseOf = (
  sessions: Sessions.Service["Service"],
  machine: MachineId,
  id: string,
) =>
  Effect.suspend(() => sessions.get({ session: decodeSession(id) })).pipe(
    Effect.map((session) => judge(session, machine)),
    Effect.catchTag("SessionNotFound", () => Effect.succeed<Whose>("unknown")),
    Effect.timeout("8 seconds"),
    Effect.catchCause(() => Effect.succeed<Whose>("cant")),
  );

/** The session at the top of those a session is a subagent of, of those listed. */
export const rootsIn = (
  listed: ReadonlyArray<{
    readonly id: string;
    readonly parentID?: string | null | undefined;
  }>,
) => {
  const parents = new Map(listed.map((info) => [info.id, info.parentID]));

  return (session: string) => {
    const seen = new Set([session]);
    let at = session;

    for (;;) {
      const parent = parents.get(at);

      if (parent === undefined || parent === null || seen.has(parent))
        return at;

      seen.add(parent);
      at = parent;
    }
  };
};

/** A session and every subagent under it, of those listed. */
export const treeOf = (
  listed: ReadonlyArray<{
    readonly id: string;
    readonly parentID?: string | null | undefined;
  }>,
  root: string,
): ReadonlyArray<string> => {
  const tree = new Set([root]);

  // A set yields what's added while it's walked, so every depth is reached
  for (const parent of tree)
    for (const info of listed) if (info.parentID === parent) tree.add(info.id);

  return [...tree];
};

/** Interrupts a session and its subagents and archives them, which touches no files; false when OpenCode wouldn't. */
export const archiveHere = (oc: OpenCode["Service"], root: string) =>
  Effect.gen(function* () {
    for (const id of treeOf(yield* oc.list(), root)) {
      yield* oc.interrupt(id).pipe(Effect.ignore);

      yield* oc
        .update(id, { archived: true })
        .pipe(Effect.catchTag("SessionGone", () => Effect.void));
    }

    return true;
  }).pipe(Effect.catchCause(() => Effect.succeed(false)));
