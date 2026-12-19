/**
 * The run log as properties: following from the start yields exactly the
 * lines written, in order, whether they were written before or after the
 * follower started; the dropped-lines marker appears only once more than the
 * cap were written, and counts what went; a run nobody opened is unknown; a
 * run that opens again inside the keep window starts a fresh log.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { NotRunningHere } from "@upkeep/api/channel";
import { RunId } from "@upkeep/api/ids";
import { expect, test } from "bun:test";
import { Effect, Fiber, Layer, Result, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { defaultCap, layerWith, RunLog } from "./RunLog.ts";

const run = Schema.decodeUnknownSync(RunId)("run_1");

const levels = ["info", "warn", "error"] as const;

const clock = Layer.provideMerge(
  Layer.effectDiscard(TestClock.setTime(Date.parse("2026-03-10T12:00:00Z"))),
  TestClock.layer(),
);

const withLog = <A, E>(
  cap: number,
  body: (log: RunLog["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.flatMap(RunLog, body).pipe(
      Effect.provide(layerWith({ cap }).pipe(Layer.provideMerge(clock))),
    ),
  );

/** A line without its time and level, as the step wrote it. */
const textOf = (line: string) => line.split(" ").slice(2).join(" ");

const lines = gen.array(
  gen.record({
    level: gen.constantFrom(...levels),
    text: gen.string({ maxLength: 20 }).map((text) => `x${text}`),
  }),
  { maxLength: 30 },
);

propTest(
  "following from the start yields the lines written, before and after it began",
  { maxRuns: 30, timeout: 20_000 },
  property(lines, gen.int({ min: 0, max: 30 }), async (written, split, cx) => {
    const cut = Math.min(split, written.length);

    cx.collect(
      cut === 0 ? "none first" : cut === written.length ? "all first" : "both",
    );

    return withLog(1_000, (log) =>
      Effect.gen(function* () {
        yield* log.open(run);

        for (const line of written.slice(0, cut))
          yield* log.write(run, line.level, line.text);

        const follower = yield* Effect.forkChild(
          Stream.runCollect(log.follow(run)),
        );

        for (let turn = 0; turn < 5; turn++) yield* Effect.yieldNow;

        for (const line of written.slice(cut))
          yield* log.write(run, line.level, line.text);

        yield* log.close(run);

        const seen = yield* Fiber.join(follower);

        expect(seen.map(textOf)).toEqual(written.map((line) => line.text));

        expect(seen.map((line) => line.split(" ")[1])).toEqual(
          written.map((line) => line.level),
        );
      }),
    );
  }),
);

propTest(
  "past the cap the oldest lines go behind one marker that counts them",
  { maxRuns: 30, timeout: 20_000 },
  property(
    gen.int({ min: 1, max: 6 }),
    gen.int({ min: 0, max: 20 }),
    (cap, count, cx) => {
      cx.collect(count > cap ? "past" : "within");

      return withLog(cap, (log) =>
        Effect.gen(function* () {
          yield* log.open(run);

          for (let n = 0; n < count; n++)
            yield* log.write(run, "info", `line ${n}`);

          yield* log.close(run);

          const seen = Array.from(yield* Stream.runCollect(log.follow(run)));
          const kept = Math.min(count, cap);
          const dropped = count - kept;

          if (dropped === 0) expect(seen).toHaveLength(count);
          else {
            expect(seen[0]).toBe(`… ${dropped} earlier lines dropped`);
            expect(seen).toHaveLength(kept + 1);
          }

          expect(seen.slice(dropped === 0 ? 0 : 1).map(textOf)).toEqual(
            Array.from({ length: kept }, (_, n) => `line ${dropped + n}`),
          );

          const whole = yield* log.text(run);

          expect(whole === "" ? [] : whole.split("\n")).toEqual(seen);
        }),
      );
    },
  ),
);

test("a run that was never opened has no log to follow", async () => {
  const result = await withLog(10, (log) =>
    Effect.result(Stream.runCollect(log.follow(run))),
  );

  expect(Result.isFailure(result) && result.failure).toBeInstanceOf(
    NotRunningHere,
  );
});

test("a run that opens again inside the keep window gets a fresh log, which the first attempt's cleanup leaves alone", async () => {
  const seen = await withLog(1_000, (log) =>
    Effect.gen(function* () {
      yield* log.open(run);
      yield* log.write(run, "info", "first attempt");
      yield* log.close(run);

      yield* TestClock.adjust("1 minute");
      yield* log.open(run);

      const follower = yield* Effect.forkChild(
        Stream.runCollect(log.follow(run)),
      );

      for (let turn = 0; turn < 5; turn++) yield* Effect.yieldNow;

      yield* log.write(run, "info", "second attempt");

      // The first close's five minutes end here
      yield* TestClock.adjust("270 seconds");

      for (let turn = 0; turn < 5; turn++) yield* Effect.yieldNow;

      yield* log.write(run, "info", "still second attempt");
      yield* log.close(run);

      const streamed = yield* Fiber.join(follower);

      return {
        streamed: Array.from(streamed).map(textOf),
        kept: (yield* log.text(run)).split("\n").map(textOf),
      };
    }),
  );

  const expected = ["second attempt", "still second attempt"];

  expect(seen.streamed).toEqual(expected);
  expect(seen.kept).toEqual(expected);
});

test("the default cap is 20,000 lines, with the marker only past it", async () => {
  const seen = await withLog(defaultCap, (log) =>
    Effect.gen(function* () {
      yield* log.open(run);

      for (let n = 0; n < defaultCap; n++)
        yield* log.write(run, "info", `${n}`);

      const atCap = Array.from(
        yield* Stream.runCollect(Stream.take(log.follow(run), defaultCap)),
      );

      yield* log.write(run, "info", "one more");
      yield* log.close(run);

      return {
        atCap,
        past: Array.from(yield* Stream.runCollect(log.follow(run))),
      };
    }),
  );

  expect(seen.atCap).toHaveLength(defaultCap);
  expect(seen.atCap[0]).not.toContain("earlier lines dropped");
  expect(seen.past[0]).toBe("… 1 earlier lines dropped");
  expect(seen.past).toHaveLength(defaultCap + 1);
  expect(seen.past.at(-1)).toContain("one more");
});
