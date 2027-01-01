import { expect, test } from "bun:test";
import { CoordinatorId } from "@upkeep/api/ids";
import type { Group } from "@upkeep/api/work/Queue";
import { Effect, Fiber, PubSub, Stream } from "effect";
import { TestClock } from "effect/testing";
import { counter } from "./Counts.ts";

const own = CoordinatorId.make("upkeep");

const queue = (groups: ReadonlyArray<Group>) => ({
  rows: groups.map((group) => ({ group, work: { coordinator: own } })),
});

test("one shared reading sends a number only when it differs, and stops when the last listener leaves", async () => {
  const seen = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let reads = 0;
        let groups: ReadonlyArray<Group> = ["queued"];
        const changes = yield* PubSub.unbounded<void>();

        const counts = yield* counter(
          Effect.sync(() => {
            reads++;

            return queue(groups);
          }),
          Stream.fromPubSub(changes),
        );

        const sent: Array<number> = [];

        const listen = Effect.forkChild(
          counts(own).pipe(
            Stream.runForEach(({ queued }) =>
              Effect.sync(() => sent.push(queued)),
            ),
          ),
        );

        // A step at a time, as each reading sets the next one's timer
        const pass = (seconds: number) =>
          Effect.forEach(
            Array.from({ length: seconds }),
            () => TestClock.adjust("1 second"),
            { discard: true },
          );

        const first = yield* listen;
        const second = yield* listen;

        yield* pass(35);
        const shared = reads;

        groups = ["queued", "queued"];
        yield* PubSub.publish(changes, undefined);
        yield* pass(1);

        yield* Fiber.interrupt(first);
        yield* Fiber.interrupt(second);
        const left = reads;

        yield* pass(60);

        return { sent, shared, after: reads - left };
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

  // Four readings for two listeners, and each was sent each number once
  expect(seen).toEqual({ sent: [1, 1, 2, 2], shared: 4, after: 0 });
});
