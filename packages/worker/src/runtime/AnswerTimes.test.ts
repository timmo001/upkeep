import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { AnswerTimes, layer } from "./AnswerTimes.ts";

test("a failed call counts at its full length, and one still hanging counts too", async () => {
  const medians = await Effect.gen(function* () {
    const times = yield* AnswerTimes;

    const taking = (milliseconds: number) =>
      times.timed(
        Effect.sleep(milliseconds).pipe(Effect.andThen(Effect.fail("no"))),
      );

    const call = yield* Effect.forkChild(Effect.exit(taking(2000)));

    yield* TestClock.adjust(2000);
    yield* Fiber.join(call);

    const failed = yield* times.median;

    const hung = yield* Deferred.make<void>();

    yield* Effect.forkChild(times.timed(Deferred.await(hung)));
    yield* TestClock.adjust(90_000);

    // The failed call is over a minute old, so only the hung one is left
    return [failed, yield* times.median];
  }).pipe(
    Effect.provide(layer),
    Effect.provide(TestClock.layer()),
    Effect.scoped,
    Effect.runPromise,
  );

  expect(medians).toEqual([2000, 90_000]);
});
