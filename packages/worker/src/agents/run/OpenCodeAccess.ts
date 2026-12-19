/**
 * What AgentRun and Ask use of the machine's OpenCode service: make a session,
 * prompt it, wait until it's idle, read its last answer, interrupt it,
 * archive it, and say whether the service answers at all. It's the same
 * operations as `@upkeep/opencode-client`'s `OpenCode` (W2), narrowed to what
 * an agent run needs, so the integrator bridges the two with one small layer;
 * until W2 merges this is where the agent code's tests meet OpenCode.
 */
import type { SessionId } from "@upkeep/api/ids";
import type { Json } from "@upkeep/api/ids";
import { Context, type Effect, Schema } from "effect";

/** `unavailable`: no service or no answer. `gone`: the session isn't there. `rejected`: the service refused. */
export class OpenCodeProblem extends Schema.TaggedError<OpenCodeProblem>()(
  "OpenCodeProblem",
  {
    kind: Schema.Literals(["unavailable", "gone", "rejected"]),
    message: Schema.String,
  },
) {}

export interface NewSession {
  readonly title: string;
  readonly directory: string;
  readonly model: { readonly providerID: string; readonly modelID: string };
  readonly variant?: string;
  readonly metadata: Json;
  readonly permission?: Json;
}

export interface Interface {
  readonly create: (
    input: NewSession,
  ) => Effect.Effect<{ readonly id: SessionId }, OpenCodeProblem>;
  /** Returns when queued, not when the turn ends. */
  readonly prompt: (
    session: SessionId,
    text: string,
  ) => Effect.Effect<void, OpenCodeProblem>;
  /** Until the session is idle. */
  readonly wait: (session: SessionId) => Effect.Effect<void, OpenCodeProblem>;
  /** The text parts of the newest assistant message, joined with newlines, or "". */
  readonly lastAssistantText: (
    session: SessionId,
  ) => Effect.Effect<string, OpenCodeProblem>;
  readonly interrupt: (
    session: SessionId,
  ) => Effect.Effect<void, OpenCodeProblem>;
  readonly archive: (
    session: SessionId,
  ) => Effect.Effect<void, OpenCodeProblem>;
  /** Whether the service's registration is readable and it answers. */
  readonly available: () => Effect.Effect<boolean>;
}

export class OpenCodeAccess extends Context.Service<
  OpenCodeAccess,
  Interface
>()("@upkeep/worker/agents/run/OpenCodeAccess") {}
