/**
 * A project with no mark gets its name and nothing to draw over it, so
 * `gw-mark` shows its letters. A logo that fails to load shows them too, which
 * Groundwork's own `mark.tear.tsx` checks. The marks are read once a load, and
 * again only for a change to what makes them, one made while the connection
 * was down too.
 */
import { afterAll, expect, spyOn, test } from "bun:test";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import {
  type Coordinator,
  CoordinatorChange,
} from "@upkeep/api/coordinators/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import type { Settings } from "@upkeep/api/infra/Schema";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import { Deferred, Effect, Fiber, Layer, PubSub, Stream } from "effect";
import { TestClock } from "effect/testing";
import { followMarks, markFor, noMarks } from "./marks.ts";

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

test("a project with no mark shows its letters", () => {
  for (const marks of [undefined, noMarks])
    expect(markFor(marks, "timmo001/aquorvex", "aquorvex")).toEqual({
      name: "aquorvex",
    });
});

test("the marks are read once, then only when what makes them moves", async () => {
  let reads = 0;

  const fetched = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        reads++;

        return new Response("[]");
      },
      { preconnect: fetch.preconnect },
    ),
  );

  const settings: Settings = {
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
    homeCoordinator: CoordinatorId.make("general"),
  };

  const general: Coordinator = {
    id: CoordinatorId.make("general"),
    name: "General",
    description: "",
    remit: {
      repos: [],
      ownerGlobs: [],
      paths: [],
      machines: [],
      topics: [],
    },
    state: "active",
  };

  let lost = Deferred.makeUnsafe<void>();

  await Effect.runPromise(
    Effect.gen(function* () {
      const saved = yield* PubSub.unbounded<Settings>();
      const changed = yield* PubSub.unbounded<CoordinatorChange>();

      const dropped = Stream.fromEffect(
        Effect.suspend(() => Deferred.await(lost)).pipe(
          Effect.andThen(Effect.die("the connection was lost")),
        ),
      );

      const server = Layer.merge(
        Layer.mock(Infra.Service, {
          changes: () =>
            Stream.fromEffect(Effect.sync(() => settings)).pipe(
              Stream.concat(Stream.fromPubSub(saved)),
              Stream.merge(dropped),
            ),
        }),
        Layer.mock(Coordinators.Service, {
          list: () => Effect.sync(() => [general]),
          changes: () => Stream.fromPubSub(changed).pipe(Stream.merge(dropped)),
        }),
      );

      const settled = TestClock.adjust("1 second");

      const save = (next: Partial<Settings>) => {
        Object.assign(settings, next);

        return PubSub.publish(saved, settings).pipe(Effect.andThen(settled));
      };

      const change = (next: Partial<Coordinator>) => {
        Object.assign(general, next);

        return PubSub.publish(
          changed,
          CoordinatorChange.cases.Coordinator.make({ coordinator: general }),
        ).pipe(Effect.andThen(settled));
      };

      const reconnect = Effect.gen(function* () {
        const was = lost;

        lost = Deferred.makeUnsafe<void>();
        yield* Deferred.succeed(was, undefined);
        yield* TestClock.adjust("10 seconds");
      });

      const watching = yield* Effect.forkChild(
        followMarks(
          { base: "http://upkeep.test", token: "token" },
          () => {},
        ).pipe(Effect.provide(server)),
      );

      yield* settled;
      expect(reads).toBe(1);

      yield* change({ description: "Everything else" });
      yield* save({ backupsKept: 8 });
      yield* reconnect;
      expect(reads).toBe(1);

      yield* change({ state: "retired" });
      expect(reads).toBe(2);

      yield* save({ repos: [RepoSlug.make("timmo001/upkeep")] });
      expect(reads).toBe(3);

      // Changed while nothing listens, so no event says so
      Object.assign(general, { name: "Everything" });
      yield* reconnect;
      expect(reads).toBe(4);

      yield* Fiber.interrupt(watching);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  fetched.mockRestore();
});
