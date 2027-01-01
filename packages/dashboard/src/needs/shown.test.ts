import { afterAll, expect, test } from "bun:test";
import { Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { whileShown } from "./shown.ts";

const page = Object.assign(new EventTarget(), { visibilityState: "hidden" });
const before = Object.getOwnPropertyDescriptor(globalThis, "document");

Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: page,
});

afterAll(() => {
  if (before === undefined) Reflect.deleteProperty(globalThis, "document");
  else Object.defineProperty(globalThis, "document", before);
});

const turn = (state: "visible" | "hidden") => {
  page.visibilityState = state;
  page.dispatchEvent(new Event("visibilitychange"));
};

test("a hidden page reads nothing, and reads once as soon as it's shown", async () => {
  const counts = await Effect.runPromise(
    Effect.gen(function* () {
      let reads = 0;
      const counts: Array<number> = [];
      const note = Effect.sync(() => counts.push(reads));

      const reading = yield* Effect.forkChild(
        whileShown(Stream.tick("10 seconds")).pipe(
          Stream.runForEach(() => Effect.sync(() => reads++)),
        ),
      );

      yield* TestClock.adjust("60 seconds");
      yield* note;

      turn("visible");
      yield* TestClock.adjust("0 millis");
      yield* note;

      turn("hidden");
      yield* TestClock.adjust("60 seconds");
      yield* note;

      yield* Fiber.interrupt(reading);

      return counts;
    }).pipe(Effect.provide(TestClock.layer())),
  );

  expect(counts).toEqual([0, 1, 1]);
});
