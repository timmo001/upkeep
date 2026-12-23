/**
 * Backups over a file store in a temporary folder: a copy is recorded with
 * its integrity, generation, size and hash; `checkRestore` passes it with
 * each table's row count, and refuses a copy with no marker, another
 * marker or a failed check; with `backupsKept: 2` the oldest good copy goes
 * and failed copies never displace good ones, and a `.db` no row records goes
 * too.
 */
import { Database } from "bun:sqlite";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { expect, test } from "bun:test";
import { schemaGeneration } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { Duration, Effect, FileSystem, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { layerFile } from "../settings/testing.ts";
import { baseline, serverId } from "../store/baseline.ts";
import { ServerConfig } from "../store/Config.ts";
import { sha256Hex } from "../tokens/hash.ts";

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    Infra.Service | SqlClient.SqlClient | ServerConfig | FileSystem.FileSystem
  >,
) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(layerFile), Effect.provide(TestClock.layer())),
  );

/** Changes a recorded copy's file directly, as a damaged or foreign store would be. */
const tamper = (file: string, change: (copy: Database) => void) =>
  Effect.sync(() => {
    const copy = new Database(file);

    change(copy);
    copy.close();
  });

const exists = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(path));

test("a restored copy carries the server's id", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const { stateDir } = yield* ServerConfig;
      const live = yield* serverId;
      const backup = yield* infra.backup();

      // As a server started on the copy would: the baseline, then the read
      const restored = yield* baseline.pipe(
        Effect.andThen(serverId),
        Effect.provide(
          SqliteClient.layer({
            filename: `${stateDir}/backups/${backup.id}.db`,
          }),
        ),
      );

      return { live, restored };
    }),
  );

  expect(outcome.restored).toBe(outcome.live);
});

test("a backup is recorded intact, and checkRestore passes it with each table's row count", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig;

      yield* infra.issueToken({ name: "dash", scope: "dashboard" });

      const backup = yield* infra.backup();
      const file = `${stateDir}/backups/${backup.id}.db`;

      return {
        backup,
        listed: yield* infra.backups(),
        hash: yield* sha256Hex(yield* fs.readFile(file)),
        size: (yield* fs.stat(file)).size,
        check: yield* infra.checkRestore({ id: backup.id }),
      };
    }),
  );

  expect(outcome.backup.integrity).toBe("ok");
  expect(outcome.backup.generation).toBe(schemaGeneration);
  expect(outcome.backup.sha256).toBe(outcome.hash);
  expect(BigInt(outcome.backup.bytes)).toBe(outcome.size);
  expect(outcome.listed).toEqual([outcome.backup]);
  expect(outcome.check.backup).toEqual(outcome.backup);
  expect(outcome.check.tables.tokens).toBe(1);
  expect(outcome.check.tables.pairings).toBe(0);
  expect(outcome.check.tables.meta).toBe(2);
  expect(Object.keys(outcome.check.tables)).not.toContain("sqlite_sequence");
});

test("a copy with no marker, another marker or a failed check can't be restored, and an unknown id isn't found", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig;
      const file = (id: string) => `${stateDir}/backups/${id}.db`;

      const bare = yield* infra.backup();
      yield* tamper(file(bare.id), (copy) => copy.run("DELETE FROM meta"));

      yield* TestClock.adjust(Duration.seconds(1));
      const foreign = yield* infra.backup();
      yield* tamper(file(foreign.id), (copy) =>
        copy.run("UPDATE meta SET value = 'legacy-0' WHERE key = 'generation'"),
      );

      yield* TestClock.adjust(Duration.seconds(1));
      const broken = yield* infra.backup();
      yield* fs.writeFileString(
        file(broken.id),
        "this is not a database".repeat(500),
      );

      yield* TestClock.adjust(Duration.seconds(1));
      const gone = yield* infra.backup();
      yield* fs.remove(file(gone.id));

      return {
        bare: yield* Effect.flip(infra.checkRestore({ id: bare.id })),
        foreign: yield* Effect.flip(infra.checkRestore({ id: foreign.id })),
        broken: yield* Effect.flip(infra.checkRestore({ id: broken.id })),
        gone: yield* Effect.flip(infra.checkRestore({ id: gone.id })),
        unknown: yield* Effect.flip(infra.checkRestore({ id: "bak_nothing" })),
      };
    }),
  );

  expect(outcome.bare._tag).toBe("RestoreRefused");
  expect(outcome.bare).toMatchObject({ reason: "no-generation" });
  expect(outcome.foreign._tag).toBe("RestoreRefused");
  expect(outcome.foreign).toMatchObject({
    reason: "other-generation",
    generation: "legacy-0",
  });
  expect(outcome.broken._tag).toBe("RestoreRefused");
  expect(outcome.broken).toMatchObject({ reason: "integrity" });
  expect(outcome.gone._tag).toBe("BackupNotFound");
  expect(outcome.unknown._tag).toBe("BackupNotFound");
  expect(outcome.unknown).toMatchObject({ id: "bak_nothing" });
});

test("with backupsKept 2 the oldest good copy goes, and failed copies never displace good ones", async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig;
      const file = (name: string) => `${stateDir}/backups/${name}.db`;

      yield* infra.setSettings(
        Struct.assign(yield* infra.settings(), { backupsKept: 2 }),
      );

      const first = yield* infra.backup();
      yield* TestClock.adjust(Duration.seconds(1));
      const second = yield* infra.backup();

      for (const [index, name] of ["a", "b", "c"].entries()) {
        yield* fs.writeFileString(file(`failed-${name}`), "damaged");
        yield* sql`INSERT INTO backups (id, at, bytes, sha256, generation, integrity, file)
          VALUES (${`bak_failed-${name}`}, ${`2030-01-01T00:00:0${index}.000Z`}, 7, 'x', 'unknown', 'failed', ${file(`failed-${name}`)})`;
      }

      yield* fs.writeFileString(file("stray"), "no row records this");
      yield* fs.writeFileString(`${stateDir}/backups/notes.txt`, "not a copy");

      yield* TestClock.adjust(Duration.seconds(1));
      const third = yield* infra.backup();

      return {
        strayFile: yield* exists(file("stray")),
        otherFile: yield* exists(`${stateDir}/backups/notes.txt`),
        second,
        third,
        kept: yield* infra.backups(),
        firstFile: yield* exists(file(first.id)),
        thirdFile: yield* exists(file(third.id)),
        oldestFailedFile: yield* exists(file("failed-a")),
        newestFailedFile: yield* exists(file("failed-c")),
      };
    }),
  );

  const good = outcome.kept.filter((backup) => backup.integrity === "ok");
  const failed = outcome.kept.filter((backup) => backup.integrity === "failed");

  expect(good.map((backup) => backup.id)).toEqual([
    outcome.third.id,
    outcome.second.id,
  ]);
  expect(outcome.firstFile).toBe(false);
  expect(outcome.thirdFile).toBe(true);
  expect(failed.map((backup) => backup.id)).toEqual([
    "bak_failed-c",
    "bak_failed-b",
  ]);
  expect(outcome.oldestFailedFile).toBe(false);
  expect(outcome.newestFailedFile).toBe(true);
  expect(outcome.strayFile).toBe(false);
  expect(outcome.otherFile).toBe(true);
});
