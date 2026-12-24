/**
 * The writes Moves makes to Sessions beyond its contract: where a landed
 * session is now, and saying it changed. It's a server-side tag beside
 * `Sessions.Service`, not an operation of it, so no RPC reaches it: a plugin,
 * worker or dashboard that links a session can never move it, and only the
 * server's own Moves says a session has landed.
 */
import type { MachineId, SessionId } from "@upkeep/api/ids";
import type { Runner } from "@upkeep/api/sessions/Schema";
import { Context, type Effect, type Option } from "effect";

export interface Placement {
  readonly session: SessionId;
  readonly machine: MachineId;
  readonly runner: Runner;
  readonly directory: string;
}

export class Relocation extends Context.Service<
  Relocation,
  {
    /** Points a session Upkeep knows at its new machine, leaving its owner; one that's ended, or not known, is left alone. */
    readonly relocate: (placement: Placement) => Effect.Effect<void>;
    /** Sends a session to `Sessions.changes` again, after its copy changed. */
    readonly republish: (session: SessionId) => Effect.Effect<void>;
    /**
     * Where a session leaving `from` carries on: the first machine with room
     * on its coordinator's list, then the coordinators' machine, never one of
     * `avoid`. It holds a place there; nothing when none has room now.
     */
    readonly placeAway: (
      session: SessionId,
      from: MachineId,
      avoid: ReadonlyArray<MachineId>,
    ) => Effect.Effect<Option.Option<MachineId>>;
    /** Takes back the permission cards of a session that's carrying on elsewhere. */
    readonly leftBehind: (session: SessionId) => Effect.Effect<void>;
    /** Sends what was kept for these sessions while a move had them. */
    readonly settled: (
      sessions: ReadonlyArray<SessionId>,
    ) => Effect.Effect<void>;
    /** The sessions with messages kept for them. */
    readonly sentTo: Effect.Effect<ReadonlySet<string>>;
  }
>()("@upkeep/server/sessions/Relocation") {}
