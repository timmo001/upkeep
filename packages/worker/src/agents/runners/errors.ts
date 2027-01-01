/**
 * Maps what the OpenCode client fails with onto the channel's errors: a
 * session OpenCode doesn't have is `NotRunningHere`, and a service that's
 * down or refuses is `RunnerFailed` with its message, never a defect.
 */
import { NotRunningHere, RunnerFailed } from "@upkeep/api/channel";
import type { SessionId } from "@upkeep/api/ids";
import type {
  AfterNotFound,
  MessageNotFound,
} from "@upkeep/api/sessions/Schema";
import type { CallError, SessionError } from "@upkeep/opencode-client/Client";
import { Effect, Predicate, Stream } from "effect";

const failed = (error: CallError) =>
  new RunnerFailed({
    message: Predicate.isTagged(error, "OpenCodeRejected")
      ? `OpenCode refused (${error.status}): ${error.message}`
      : error.message,
  });

/** A call on a session: gone is `NotRunningHere`. */
export const onSession =
  (session: SessionId) =>
  <A>(
    effect: Effect.Effect<A, SessionError>,
  ): Effect.Effect<A, NotRunningHere | RunnerFailed> =>
    Effect.mapError(effect, (error) =>
      Predicate.isTagged(error, "SessionGone")
        ? new NotRunningHere({ session })
        : failed(error),
    );

/** `onSession` for a read of one message, which can also be missing. */
export const onSessionOrMissing =
  (session: SessionId) =>
  <A>(
    effect: Effect.Effect<A, SessionError | MessageNotFound>,
  ): Effect.Effect<A, NotRunningHere | RunnerFailed | MessageNotFound> =>
    Effect.mapError(effect, (error) => {
      if (Predicate.isTagged(error, "MessageNotFound")) return error;

      return Predicate.isTagged(error, "SessionGone")
        ? new NotRunningHere({ session })
        : failed(error);
    });

/** A call that names no session. */
export const onService = <A>(
  effect: Effect.Effect<A, CallError>,
): Effect.Effect<A, RunnerFailed> => Effect.mapError(effect, failed);

/** A session's stream: a follow's `AfterNotFound` is already what the caller is told. */
export const streamOnSession =
  (session: SessionId) =>
  <A>(
    stream: Stream.Stream<A, SessionError | AfterNotFound>,
  ): Stream.Stream<A, NotRunningHere | RunnerFailed | AfterNotFound> =>
    Stream.mapError(stream, (error) => {
      if (Predicate.isTagged(error, "AfterNotFound")) return error;

      return Predicate.isTagged(error, "SessionGone")
        ? new NotRunningHere({ session })
        : failed(error);
    });
