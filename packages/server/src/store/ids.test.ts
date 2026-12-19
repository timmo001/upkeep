/**
 * `newId` makes ids that sort by time: whatever the random seeds, an id made
 * at a later millisecond sorts after one made earlier, and ids made in the
 * same millisecond differ.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Effect, Random } from "effect";
import { TestClock } from "effect/testing";
import { newId } from "./ids.ts";

const idsAt = (time: number, seed: number, count: number) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(time);

      const ids: Array<string> = [];

      for (let index = 0; index < count; index++) ids.push(yield* newId("tok"));

      return ids;
    }).pipe(Random.withSeed(seed), Effect.provide(TestClock.layer())),
  );

const time = gen.int({ min: 0, max: 2 ** 40 });
const seed = gen.int({ min: 0, max: 1_000_000 });

propTest(
  "an id made at a later time sorts after one made earlier",
  property(
    time,
    gen.int({ min: 1, max: 100_000 }),
    seed,
    seed,
    async (first, gap, seedA, seedB) => {
      const earlier = (await idsAt(first, seedA, 1)).at(0) ?? "";
      const later = (await idsAt(first + gap, seedB, 1)).at(0) ?? "";

      expect(earlier < later).toBe(true);
    },
  ),
);

propTest(
  "ids made in the same millisecond differ and keep their prefix and length",
  property(time, seed, async (at, seedA) => {
    const ids = await idsAt(at, seedA, 3);

    expect(new Set(ids).size).toBe(3);

    for (const id of ids) expect(id).toMatch(/^tok_[0-9A-HJKMNP-TV-Z]{26}$/);
  }),
);
