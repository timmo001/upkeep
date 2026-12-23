/**
 * Putting the person's words to a coordinator, for its chat and for "Ask
 * coordinator": to its session, or, with none or one that's over, by
 * starting it a fresh one.
 */
import type { SessionId } from "@upkeep/api/ids";
import { Effect, Predicate } from "effect";

const over = Predicate.or(
  Predicate.isTagged("SessionEnded"),
  Predicate.isTagged("SessionNotFound"),
);

export const sayOrStart = <A, E, R, B, F, S>(
  session: SessionId | undefined,
  say: (to: SessionId) => Effect.Effect<A, E, R>,
  start: Effect.Effect<B, F, S>,
): Effect.Effect<A | B, E | F, R | S> =>
  session === undefined
    ? start
    : say(session).pipe(Effect.catchIf(over, () => start));
