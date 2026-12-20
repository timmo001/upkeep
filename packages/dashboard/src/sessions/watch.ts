/**
 * How the left column and the chat keep a stream and its snapshot: the work
 * runs again whenever the server ends it, after a second, and again after a
 * failure, after five, unless the server refused the page's token, which
 * stays refused until the page pairs again. Whoever runs it reloads its
 * snapshot at each start and clears nothing while it waits.
 */
import { unauthorized } from "@upkeep/api/remote";
import { type Cause, Effect, Match, Option, Schedule } from "effect";

export type Connection =
  "loading" | "connected" | "reconnecting" | "refused" | "unpaired";

/** What the page says about a connection that isn't working, in the left column and the chat. */
export const noteFor = (connection: Connection) =>
  Match.value(connection).pipe(
    Match.when("unpaired", () => "This page isn't paired with a server."),
    Match.when("refused", () => "The server refused this page. Pair it again."),
    Match.when("reconnecting", () => "Reconnecting to the server."),
    Match.orElse(() => undefined),
  );

export const reconnecting = <R>(
  body: Effect.Effect<void, unknown, R>,
  failed: (cause: Cause.Cause<unknown>) => void,
): Effect.Effect<void, never, R> =>
  body.pipe(
    Effect.tapCause((cause) => Effect.sync(() => failed(cause))),
    Effect.sandbox,
    Effect.retry({
      schedule: Schedule.spaced("5 seconds"),
      while: (cause) => Option.isNone(unauthorized(cause)),
    }),
    Effect.repeat(Schedule.spaced("1 second")),
    Effect.ignore,
  );
