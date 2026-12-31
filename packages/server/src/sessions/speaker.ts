/**
 * The agent session an operation says it comes from, with the name it's shown
 * by: its title, else its coordinator. The plugin stamps it and the CLI takes
 * it from `OPENCODE_SESSION_ID`, so an agent calling the CLI from its shell can
 * name another: this attributes, it doesn't authenticate.
 */
import type { SessionId } from "@upkeep/api/ids";
import { Unauthorized, type TokenScope } from "@upkeep/api/infra/Schema";
import type { Ended, SessionState } from "@upkeep/api/sessions/Schema";
import type { Interface as Sessions } from "@upkeep/api/sessions/Service";
import { Effect, Option } from "effect";

export const live: ReadonlyArray<SessionState> = [
  "starting",
  "running",
  "waiting",
  "idle",
  "compacting",
];

/** The session, when it's known and hasn't ended. */
export const speaker = Effect.fn("Sessions.speaker")(function* (
  sessions: Sessions,
  session: SessionId,
) {
  const found = yield* sessions
    .get({ session })
    .pipe(
      Effect.catchTag("SessionNotFound", () =>
        Effect.fail(
          new Unauthorized({ message: `No session ${session} is known` }),
        ),
      ),
    );

  if (!live.includes(found.state))
    return yield* new Unauthorized({
      message: `Session ${found.id} isn't running`,
    });

  return {
    session: found.id,
    name: found.title.trim() === "" ? found.owner.coordinator : found.title,
  };
});

/**
 * The agent an operation is from, or nothing for the user's own: a plugin
 * caller is always an agent and must name its session, a shell that names one
 * is an agent's, and the dashboard is him.
 */
export const decider = Effect.fnUntraced(function* (
  sessions: Sessions,
  caller: { readonly scope: TokenScope },
  session: SessionId | undefined,
) {
  if (caller.scope === "dashboard") return undefined;

  if (session !== undefined) return yield* speaker(sessions, session);

  if (caller.scope === "plugin")
    return yield* new Unauthorized({
      message:
        "Name the session this comes from: an agent's words and answers are shown as its own",
    });

  return undefined;
});

/**
 * Who a `sessions.end` is from. Unlike `decider` it refuses no one: an agent
 * whose session isn't known, or that names none, still ends what it could.
 */
export const ender = Effect.fnUntraced(function* (
  sessions: Sessions,
  caller: { readonly scope: TokenScope },
  input: { readonly by?: SessionId; readonly reason?: string },
): Effect.fn.Return<Ended> {
  const why = input.reason === undefined ? {} : { reason: input.reason };

  // A worker ends only what its own run started
  if (caller.scope === "worker")
    return { by: "upkeep", reason: input.reason ?? "its run is done with it" };

  if (
    caller.scope === "dashboard" ||
    (caller.scope === "cli" && input.by === undefined)
  )
    return { by: "user", ...why };

  if (input.by === undefined) return { by: "agent", ...why };

  const found = yield* sessions
    .get({ session: input.by })
    .pipe(Effect.option, Effect.map(Option.getOrUndefined));

  return {
    by: "agent",
    session: input.by,
    ...(found !== undefined && {
      name: found.title.trim() === "" ? found.owner.coordinator : found.title,
    }),
    ...why,
  };
});
