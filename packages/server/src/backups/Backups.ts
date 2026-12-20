/**
 * Backups: a consistent copy of the store (`VACUUM INTO`) with its own
 * integrity check, generation, size and SHA-256, recorded in `backups`. The
 * oldest copies beyond `Settings.backupsKept` are deleted after each one;
 * copies that fail their check are counted apart, so a run of bad copies
 * never pushes out the last good one, and `.db` files in the folder with no
 * row (a copy interrupted before it was recorded) go with them. Backups run
 * one at a time (the daily one in `Daily.ts` and a manual one never overlap),
 * and any good one withdraws an open daily-backup failure. Restoring is never
 * done here: `checkRestore` only says whether a copy could be restored.
 */
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Service as Held } from "@upkeep/api/held/Service";
import { CoordinatorId } from "@upkeep/api/ids";
import {
  Backup,
  BackupFailed,
  BackupNotFound,
  type BackupRef,
  type RestoreCheck,
  RestoreRefused,
  schemaGeneration,
  type Settings,
} from "@upkeep/api/infra/Schema";
import { DateTime, Effect, FileSystem, Schema, Semaphore } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { generation } from "../store/baseline.ts";
import { ServerConfig } from "../store/Config.ts";
import { newId } from "../store/ids.ts";
import { orDieSql } from "../store/Store.ts";
import { sha256Hex } from "../tokens/hash.ts";

interface Row {
  readonly id: string;
  readonly at: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly generation: string;
  readonly integrity: string;
  readonly file: string;
}

/** What the failure held for a failed daily backup is about, and who it's held for. */
export const failureSubject = "daily-backup";
export const failureOwner = CoordinatorId.make("upkeep");

const decodeBackup = Schema.decodeUnknownEffect(Backup);

const toBackup = (row: Row) =>
  decodeBackup({
    id: row.id,
    at: row.at,
    bytes: row.bytes,
    sha256: row.sha256,
    generation: row.generation,
    integrity: row.integrity,
  }).pipe(Effect.orDie);

/** The recorded backup, with its file, or `BackupNotFound` when it's unknown or its file is gone. */
export const locate = Effect.fn("Backups.locate")(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;

  const rows =
    yield* sql<Row>`SELECT id, at, bytes, sha256, generation, integrity, file
    FROM backups WHERE id = ${id}`.pipe(orDieSql);

  const row = rows[0];

  if (row === undefined || !(yield* fs.exists(row.file).pipe(Effect.orDie)))
    return yield* new BackupNotFound({ id });

  return row;
});

interface Inspection {
  readonly integrity: "ok" | "failed";
  readonly generation: string | undefined;
  readonly tables: Record<string, number>;
}

const unreadable: Inspection = {
  integrity: "failed",
  generation: undefined,
  tables: {},
};

/** What a copy holds, opened read-only on its own. A copy that can't be read at all has failed its check. */
const inspect = (file: string, withTables: boolean) =>
  Effect.scoped(
    Effect.gen(function* () {
      const copy = yield* SqliteClient.make({ filename: file, readonly: true });

      const checks = yield* copy<{
        readonly integrity_check: string;
      }>`PRAGMA integrity_check`;

      if (checks.length !== 1 || checks[0]?.integrity_check !== "ok")
        return unreadable;

      const marker = yield* generation.pipe(
        Effect.provideService(SqlClient.SqlClient, copy),
      );

      const tables: Record<string, number> = {};

      if (withTables) {
        const names = yield* copy<{
          readonly name: string;
        }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`;

        for (const { name } of names) {
          const counted = yield* copy.unsafe<{ readonly total: number }>(
            `SELECT count(*) AS total FROM "${name.replaceAll('"', '""')}"`,
          );

          tables[name] = counted[0]?.total ?? 0;
        }
      }

      const inspected: Inspection = {
        integrity: "ok",
        generation: marker,
        tables,
      };

      return inspected;
    }),
  ).pipe(
    Effect.provide(Reactivity.layer),
    Effect.catchTag("SqlError", () => Effect.succeed(unreadable)),
  );

export const make = (settings: () => Effect.Effect<Settings>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const held = yield* Held;
    const { stateDir } = yield* ServerConfig;

    const backups = Effect.fn("Backups.backups")(function* () {
      const rows =
        yield* sql<Row>`SELECT id, at, bytes, sha256, generation, integrity, file
        FROM backups ORDER BY at DESC, id DESC`.pipe(orDieSql);

      return yield* Effect.forEach(rows, toBackup);
    });

    /**
     * Deletes the oldest beyond `kept` of the good copies, and of the failed
     * ones, counted apart, then any `.db` in the folder no row records.
     */
    const prune = Effect.fn("Backups.prune")(function* (kept: number) {
      const rows = yield* sql<
        Pick<Row, "id" | "file" | "integrity">
      >`SELECT id, file, integrity FROM backups ORDER BY at DESC, id DESC`.pipe(
        orDieSql,
      );

      const keep = Math.max(1, kept);

      const doomed = [
        ...rows.filter((row) => row.integrity === "ok").slice(keep),
        ...rows.filter((row) => row.integrity !== "ok").slice(keep),
      ];

      for (const row of doomed) {
        yield* sql`DELETE FROM backups WHERE id = ${row.id}`.pipe(orDieSql);
        yield* fs.remove(row.file, { force: true }).pipe(Effect.ignore);
      }

      const recorded = new Set(
        rows
          .filter((row) => !doomed.includes(row))
          .map((row) => row.file.slice(row.file.lastIndexOf("/") + 1)),
      );

      const folder = `${stateDir}/backups`;

      const names = yield* fs
        .readDirectory(folder)
        .pipe(Effect.orElseSucceed(() => []));

      for (const name of names)
        if (name.endsWith(".db") && !recorded.has(name))
          yield* fs
            .remove(`${folder}/${name}`, { force: true })
            .pipe(Effect.ignore);
    });

    /** A good backup settles an open failure for the daily one, however it was taken. */
    const withdrawFailures = Effect.gen(function* () {
      const open = yield* held.list({
        coordinator: failureOwner,
        kinds: ["failure"],
        states: ["open"],
      });

      for (const item of open)
        if (item.about.subject === failureSubject)
          yield* held.withdraw({ held: item.id }).pipe(Effect.ignore);
    });

    const one = yield* Semaphore.make(1);

    const take = Effect.fn("Backups.backup")(function* () {
      const id = yield* newId("bak");
      const at = yield* DateTime.now;
      const folder = `${stateDir}/backups`;
      const file = `${folder}/${id}.db`;

      const copied = yield* Effect.gen(function* () {
        yield* fs.makeDirectory(folder, { recursive: true });
        yield* sql`VACUUM INTO ${file}`;

        const inspection = yield* inspect(file, false);
        const content = yield* fs.readFile(file);

        return {
          inspection,
          bytes: content.byteLength,
          sha256: yield* sha256Hex(content),
        };
      }).pipe(
        Effect.onError(() =>
          fs.remove(file, { force: true }).pipe(Effect.ignore),
        ),
        Effect.mapError(
          (error) => new BackupFailed({ message: error.message }),
        ),
      );

      const recorded = {
        id,
        at,
        bytes: copied.bytes,
        sha256: copied.sha256,
        generation: copied.inspection.generation ?? "unknown",
        integrity: copied.inspection.integrity,
      } satisfies Backup;

      yield* sql`INSERT INTO backups (id, at, bytes, sha256, generation, integrity, file)
        VALUES (${id}, ${DateTime.formatIso(at)}, ${recorded.bytes}, ${recorded.sha256}, ${recorded.generation}, ${recorded.integrity}, ${file})`.pipe(
        orDieSql,
      );

      if (recorded.integrity === "ok") yield* withdrawFailures;

      yield* prune((yield* settings()).backupsKept);

      return recorded;
    });

    /** One at a time, so a scheduled backup and a manual one never overlap. */
    const backup = () => one.withPermits(1)(take());

    const checkRestore = Effect.fn("Backups.checkRestore")(function* (
      input: BackupRef,
    ) {
      const row = yield* locate(input.id).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(FileSystem.FileSystem, fs),
      );

      const inspection = yield* inspect(row.file, true);

      if (inspection.integrity === "failed")
        return yield* new RestoreRefused({ reason: "integrity" });

      if (inspection.generation === undefined)
        return yield* new RestoreRefused({ reason: "no-generation" });

      if (inspection.generation !== schemaGeneration)
        return yield* new RestoreRefused({
          reason: "other-generation",
          generation: inspection.generation,
        });

      return {
        backup: yield* toBackup(row),
        tables: inspection.tables,
      } satisfies RestoreCheck;
    });

    return { backups, backup, checkRestore };
  });
