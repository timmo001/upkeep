/**
 * How the left column and the chat keep a stream and its snapshot: the work
 * runs again whenever the server ends it, after a second, and again after a
 * failure, after five or as soon as the socket is back or the page is shown,
 * unless the server refused the page's token, which stays refused until the
 * page pairs again. Whoever runs it reloads its snapshot at each start and
 * clears nothing while it waits.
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
    Effect.tapError((cause) =>
      Option.isNone(unauthorized(cause))
        ? Effect.raceFirst(Effect.sleep("5 seconds"), woken)
        : Effect.void,
    ),
    Effect.retry({
      while: (cause) => Option.isNone(unauthorized(cause)),
    }),
    Effect.repeat(Schedule.spaced("1 second")),
    Effect.ignore,
  );

const waiting = new Set<() => void>();

/** Tries again now whatever is waiting to, as the socket is back. */
export const wake = () => {
  for (const each of waiting) each();
};

/** Completes at the next `wake`, or when the page is shown or the network returns. */
export const woken = Effect.callback<void>((resume) => {
  const page = globalThis.document;

  const stop = () => {
    waiting.delete(go);
    page?.removeEventListener("visibilitychange", shown);
    globalThis.removeEventListener?.("online", go);
  };

  const go = () => {
    stop();
    resume(Effect.void);
  };

  const shown = () => {
    if (page?.visibilityState === "visible") go();
  };

  waiting.add(go);
  page?.addEventListener("visibilitychange", shown);
  globalThis.addEventListener?.("online", go);

  return Effect.sync(stop);
});
