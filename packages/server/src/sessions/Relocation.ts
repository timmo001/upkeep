/**
 * The writes Moves makes to Sessions beyond its contract: where a landed
 * session is now, and saying it changed. It's a server-side tag beside
 * `Sessions.Service`, not an operation of it, so no RPC reaches it: a plugin,
 * worker or dashboard that links a session can never move it, and only the
 * server's own Moves says a session has landed.
 */
import type { MachineId, SessionId } from "@upkeep/api/ids";
import type { Runner } from "@upkeep/api/sessions/Schema";
import { Context, type Effect } from "effect";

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
  }
>()("@upkeep/server/sessions/Relocation") {}
