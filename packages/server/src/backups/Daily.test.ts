/**
 * The daily backup over a real file store with the real Log and Held:
 * start-up takes a backup only when the newest good copy is more than 24
 * hours old, and a failing one warns in the Log every time but holds one
 * failure for Upkeep a day at most, which any good backup withdraws; a copy
 * whose file is gone doesn't count, and a clock jump across several 03:30s
 * takes one backup.
 */
import { expect, test } from "bun:test";
import * as Held from "@upkeep/api/held/Service";
import { CoordinatorId } from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import * as Log from "@upkeep/api/log/Service";
import {
  DateTime,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Ref,
} from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import * as HeldSql from "../held/Sql.ts";
import { layerFile } from "../settings/testing.ts";
import { ServerConfig } from "../store/Config.ts";
import * as Work from "../work/Sql.ts";
import { attempt, catchUp, needsCatchUp, schedule } from "./Daily.ts";

const layer = HeldSql.layerSql.pipe(
  Layer.provideMerge(Work.layerSql),
  Layer.provideMerge(layerFile),
);

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | Infra.Service
    | Log.Service
    | Held.Service
    | SqlClient.SqlClient
    | ServerConfig
    | FileSystem.FileSystem
  >,
) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
  );

test("start-up takes a backup only when the newest good copy is more than 24 hours old", async () => {
  const counts = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const count = Effect.map(infra.backups(), (listed) => listed.length);

      yield* catchUp;
      const first = yield* count;

      yield* TestClock.adjust(Duration.hours(23));
      yield* catchUp;
      const fresh = yield* count;

      yield* TestClock.adjust(Duration.hours(2));
      yield* catchUp;

      return { first, fresh, stale: yield* count };
    }),
  );

  expect(counts).toEqual({ first: 1, fresh: 1, stale: 2 });
});

test("a copy that failed its check doesn't count as a good backup", () => {
  const now = DateTime.makeUnsafe(1_800_000_000_000);

  const recent = (integrity: "ok" | "failed") => ({
    at: DateTime.subtract(now, { hours: 1 }),
    integrity,
  });

  expect(needsCatchUp([], now)).toBe(true);
  expect(needsCatchUp([recent("failed")], now)).toBe(true);
  expect(needsCatchUp([recent("failed"), recent("ok")], now)).toBe(false);
});

test("a failing backup warns every time, holds one failure a day, and a good one withdraws it", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const log = yield* Log.Service;
      const held = yield* Held.Service;
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig;

      const warnings = Effect.map(
        log.read({ kinds: ["system"], limit: 50 }),
        (page) => page.entries.filter((entry) => entry.level === "warn"),
      );

      const open = Effect.map(
        held.list({
          coordinator: CoordinatorId.make("upkeep"),
          kinds: ["failure"],
          states: ["open"],
        }),
        (items) => items.map((item) => item.id),
      );

      // A file where the backups folder goes, so the copy can't be made
      yield* fs.writeFileString(`${stateDir}/backups`, "in the way");

      yield* attempt;
      const firstOpen = yield* open;

      yield* TestClock.adjust(Duration.hours(1));
      yield* attempt;
      const sameDay = { open: yield* open, warnings: (yield* warnings).length };

      yield* TestClock.adjust(Duration.hours(24));
      yield* attempt;
      const nextDay = yield* open;

      yield* fs.remove(`${stateDir}/backups`);
      yield* attempt;

      return {
        firstOpen,
        sameDay,
        nextDay,
        recovered: yield* open,
        backups: (yield* infra.backups()).length,
      };
    }),
  );

  expect(outcome.firstOpen).toHaveLength(1);
  expect(outcome.sameDay).toEqual({ open: outcome.firstOpen, warnings: 2 });
  expect(outcome.nextDay).toHaveLength(1);
  expect(outcome.nextDay).not.toEqual(outcome.firstOpen);
  expect(outcome.recovered).toEqual([]);
  expect(outcome.backups).toBe(1);
});

test("a good copy whose file is gone doesn't count: start-up takes a backup", async () => {
  const counts = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig;
      const count = Effect.map(infra.backups(), (listed) => listed.length);

      yield* catchUp;
      const first = yield* infra.backups();

      yield* TestClock.adjust(Duration.hours(1));
      yield* catchUp;
      const kept = yield* count;

      yield* fs.remove(`${stateDir}/backups`, { recursive: true });
      yield* catchUp;

      return { kept, rebuilt: yield* count, first: first.length };
    }),
  );

  expect(counts).toEqual({ first: 1, kept: 1, rebuilt: 2 });
});

test("a jump across several 03:30s takes one backup, then waits for the next 03:30", async () => {
  const counts = await Effect.runPromise(
    Effect.gen(function* () {
      const taken = yield* Ref.make(0);
      const gate = yield* Deferred.make<void>();

      const run = Effect.gen(function* () {
        if ((yield* Ref.getAndUpdate(taken, (n) => n + 1)) === 0)
          yield* Deferred.await(gate);
      });

      yield* Effect.forkChild(
        schedule(DateTime.zoneMakeNamedUnsafe("UTC"), run),
      );

      // The first 03:30 fires, and the machine suspends for three days inside it
      yield* TestClock.adjust(Duration.hours(4));
      yield* TestClock.adjust(Duration.days(3));
      yield* Deferred.succeed(gate, undefined);

      yield* TestClock.adjust(Duration.hours(1));
      const afterJump = yield* Ref.get(taken);

      yield* TestClock.adjust(Duration.hours(23));

      return { afterJump, nextDay: yield* Ref.get(taken) };
    }).pipe(Effect.provide(TestClock.layer())),
  );

  expect(counts).toEqual({ afterJump: 1, nextDay: 2 });
});

test("a failure card has a short title with the error in its summary, and a manual backup withdraws it", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const held = yield* Held.Service;
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig;

      const open = held.list({
        coordinator: CoordinatorId.make("upkeep"),
        kinds: ["failure"],
        states: ["open"],
      });

      yield* fs.writeFileString(`${stateDir}/backups`, "in the way");
      yield* attempt;
      const failed = yield* open;

      yield* fs.remove(`${stateDir}/backups`);
      yield* infra.backup();

      return { failed, withdrawn: yield* open, stateDir };
    }),
  );

  expect(outcome.failed).toHaveLength(1);
  expect(outcome.failed[0]?.title).toBe("The daily backup failed");
  expect(outcome.failed[0]?.summary).toContain(`${outcome.stateDir}/backups`);
  expect(outcome.withdrawn).toEqual([]);
});
