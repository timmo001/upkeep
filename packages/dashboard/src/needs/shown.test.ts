import { afterAll, expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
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

const turn = (state: "visible" | "hidden") =>
  Effect.gen(function* () {
    page.visibilityState = state;
    page.dispatchEvent(new Event("visibilitychange"));
    yield* TestClock.adjust("0 millis");
  });

test("a hidden page reads nothing, and reads once as soon as it's shown", async () => {
  const seen = await Effect.runPromise(
    Effect.gen(function* () {
      const seen: Array<string> = [];

      const reading = Effect.sync(() => seen.push("read")).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(Effect.sync(() => seen.push("dropped"))),
      );

      const watching = yield* Effect.forkChild(whileShown(reading));

      yield* TestClock.adjust("60 seconds");
      seen.push("shown");
      yield* turn("visible");
      seen.push("hidden");
      yield* turn("hidden");
      yield* TestClock.adjust("60 seconds");
      seen.push("shown");
      yield* turn("visible");

      yield* Fiber.interrupt(watching);

      return seen;
    }).pipe(Effect.provide(TestClock.layer())),
  );

  expect(seen).toEqual([
    "shown",
    "read",
    "hidden",
    "dropped",
    "shown",
    "read",
    "dropped",
  ]);
});
