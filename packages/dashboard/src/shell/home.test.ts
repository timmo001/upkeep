/**
 * A first visit mustn't wait blank on the `homeCoordinator` setting: after 3
 * seconds without it the lists get none picked, which isn't kept, and the
 * setting still wins when it arrives.
 */
import { afterAll, expect, test } from "bun:test";
import { CoordinatorId } from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import type { Settings } from "@upkeep/api/infra/Schema";
import { Effect, Fiber, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import { followHome } from "./home.ts";
import type { Home } from "./order.ts";

const stored = new Map<string, string>();

Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  },
});

afterAll(() => {
  Reflect.deleteProperty(globalThis, "localStorage");
});

test("a late setting gives none picked after 3 seconds, without keeping it, then wins", async () => {
  const emitted: Array<Home> = [];
  const pinned = CoordinatorId.make("amber");

  const settings: Settings = {
    dailySummary: { enabled: true },
    decisionCheck: { enabled: true, cron: "0 8 * * 1" },
    wikiBatch: { entries: 10, hours: 24 },
    quietFollowsWorkTime: true,
    workTime: { days: [], start: "07:00", end: "22:00" },
    herdrSpaces: {},
    freshSessionDays: 7,
    backupsKept: 7,
    repos: [],
    pushFirst: [],
    interests: [],
    homeCoordinator: pinned,
  };

  const late = Layer.mock(Infra.Service, {
    changes: () =>
      Stream.fromEffect(Effect.sleep("5 seconds").pipe(Effect.as(settings))),
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      const watching = yield* Effect.forkChild(
        followHome((home) => emitted.push(home)),
      );

      yield* TestClock.adjust("2 seconds");
      expect(emitted).toEqual([]);

      yield* TestClock.adjust("1 second");
      expect(emitted).toEqual([null]);
      expect([...stored.values()]).toEqual([]);

      yield* TestClock.adjust("2 seconds");
      expect(emitted).toEqual([null, pinned]);
      expect([...stored.values()]).toEqual([pinned]);

      yield* Fiber.interrupt(watching);
    }).pipe(Effect.provide(Layer.merge(late, TestClock.layer()))),
  );
});
