/**
 * The repositories `dot` lists, asked for at most once every 15 minutes: a
 * rename in dotfiles shows after that without a restart, and a machine with
 * no `dot`, or one that fails, has none until a minute later. Every name
 * here is invented.
 */
import { expect, test } from "bun:test";
import { Duration, Effect, Layer, Ref } from "effect";
import { TestClock } from "effect/testing";
import { Repositories, layer } from "./Repositories.ts";
import { type Output, stub } from "./testing.ts";

const listing = (name: string) =>
  JSON.stringify([{ name, path: "/work/thing", aliases: [] }]);

const run = <A>(
  first: Output,
  use: (
    list: Effect.Effect<ReadonlyArray<{ readonly name: string }>>,
    output: Ref.Ref<Output>,
    asked: Ref.Ref<number>,
  ) => Effect.Effect<A>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const output = yield* Ref.make(first);
      const asked = yield* Ref.make(0);

      const { list } = yield* Repositories.pipe(
        Effect.provide(layer.pipe(Layer.provide(stub(output, asked)))),
      );

      return yield* use(list, output, asked);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

test("the answer is kept for 15 minutes, then asked again, so a rename shows without a restart", async () => {
  const seen = await run(
    { stdout: listing("Old"), code: 0 },
    (list, output, asked) =>
      Effect.gen(function* () {
        const first = yield* list;

        yield* Ref.set(output, { stdout: listing("New"), code: 0 });
        yield* TestClock.adjust(Duration.minutes(14));

        const within = yield* list;

        yield* TestClock.adjust(Duration.minutes(2));

        const after = yield* list;

        return {
          first: first.map((each) => each.name),
          within: within.map((each) => each.name),
          after: after.map((each) => each.name),
          asked: yield* Ref.get(asked),
        };
      }),
  );

  expect(seen).toEqual({
    first: ["Old"],
    within: ["Old"],
    after: ["New"],
    asked: 2,
  });
});

test("no dot, a failing dot or output that isn't a list is no repositories", async () => {
  const none = await run({ stdout: undefined, code: 0 }, (list) => list);

  const failed = await run(
    { stdout: listing("Thing"), code: 1 },
    (list) => list,
  );

  const junk = await run({ stdout: "not json", code: 0 }, (list) => list);

  const huge = await run(
    { stdout: `[${" ".repeat(2 * 1024 * 1024)}]`, code: 0 },
    (list) => list,
  );

  expect([none, failed, junk, huge]).toEqual([[], [], [], []]);
});

test("a failed run is asked again after a minute, not a quarter hour, and the last good list stands meanwhile", async () => {
  const seen = await run(
    { stdout: undefined, code: 0 },
    (list, output, asked) =>
      Effect.gen(function* () {
        const failed = yield* list;

        yield* Ref.set(output, { stdout: listing("Back"), code: 0 });
        yield* TestClock.adjust(Duration.seconds(30));

        const waiting = yield* list;

        yield* TestClock.adjust(Duration.seconds(40));

        const recovered = yield* list;

        yield* Ref.set(output, { stdout: undefined, code: 0 });
        yield* TestClock.adjust(Duration.minutes(16));

        const kept = yield* list;

        return {
          failed: failed.map((each) => each.name),
          waiting: waiting.map((each) => each.name),
          recovered: recovered.map((each) => each.name),
          kept: kept.map((each) => each.name),
          asked: yield* Ref.get(asked),
        };
      }),
  );

  expect(seen).toEqual({
    failed: [],
    waiting: [],
    recovered: ["Back"],
    kept: ["Back"],
    asked: 3,
  });
});
