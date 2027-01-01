import { Effect, Stream } from "effect";
import { woken } from "../sessions/watch.ts";

const hidden = Stream.suspend(() =>
  Stream.fromEventListener(document, "visibilitychange"),
).pipe(
  Stream.filter(() => document.visibilityState !== "visible"),
  Stream.take(1),
  Stream.runDrain,
);

/**
 * `reading`, run only while the page is showing: dropped when it's hidden, and
 * run anew as soon as it's shown again. Ends when `reading` does.
 */
export const whileShown = <E, R>(reading: Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    for (;;) {
      if (document.visibilityState !== "visible") {
        yield* woken;
        continue;
      }

      const ended = yield* Effect.raceFirst(
        Effect.as(reading, true),
        Effect.as(hidden, false),
      );

      if (ended) return;
    }
  });
