/**
 * `work.counts`: the three numbers of the queue's one line for a coordinator.
 * Everyone listening shares one reading of the queue, made after work changes
 * and every 10 seconds, and none is made while nobody listens.
 */
import type { CoordinatorId } from "@upkeep/api/ids";
import { countsOf } from "@upkeep/api/work/Queue";
import { Effect, Stream } from "effect";

export const counter = Effect.fnUntraced(function* (
  read: Effect.Effect<{ readonly rows: Parameters<typeof countsOf>[0] }>,
  changes: Stream.Stream<unknown>,
) {
  const readings = yield* Stream.merge(
    changes.pipe(Stream.debounce("500 millis")),
    Stream.tick("10 seconds"),
  ).pipe(
    Stream.flatMap(() =>
      Stream.fromEffect(
        read.pipe(
          Effect.tapCause((cause) =>
            Effect.logWarning("Couldn't count the work queue", cause),
          ),
        ),
      ).pipe(Stream.catchCause(() => Stream.empty)),
    ),
    // A listener that joins is given the last reading, one that's slow the newest
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
  );

  return (coordinator: CoordinatorId) =>
    readings.pipe(
      Stream.map(({ rows }) => countsOf(rows, coordinator)),
      Stream.changes,
    );
});
