/**
 * The server's own backups: one a day at 03:30 in its zone, and one at
 * start-up when no good copy still on disk is less than 24 hours old (a swap
 * or a restart across 03:30 would otherwise skip a day, and a wiped backups
 * folder leaves nothing to restore). `Infra.backup` does the work, prunes to
 * `backupsKept`, withdraws an open failure when it's good, and runs one at a
 * time, so these never overlap a manual backup. A failed one (the copy
 * couldn't be made, or it failed its own check) is a warning in the Log and
 * one failure held for Upkeep, at most once a day. Nothing here stops the
 * server. The server has no drain signal: a swap or restart interrupts this
 * fiber with the rest of the layer, and an interrupted backup removes its
 * partial copy. After a suspend or clock jump across several 03:30s the loop
 * takes one backup, then waits for the next 03:30.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import type { Backup } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Cause, Cron, DateTime, Duration, Effect, Layer } from "effect";
import { ServerConfig } from "../store/Config.ts";
import { failureOwner, failureSubject, locate } from "./Backups.ts";

const dailyAt = "30 3 * * *";
const staleAfter = Duration.hours(24);

/** Whether start-up should take a backup: there's no good copy, or the newest is more than 24 hours old. */
export const needsCatchUp = (
  backups: ReadonlyArray<Pick<Backup, "at" | "integrity">>,
  now: DateTime.Utc,
) => {
  const newest = backups.reduce(
    (latest, backup) =>
      backup.integrity === "ok"
        ? Math.max(latest, DateTime.toEpochMillis(backup.at))
        : latest,
    Number.NEGATIVE_INFINITY,
  );

  return (
    !Number.isFinite(newest) ||
    DateTime.toEpochMillis(now) - newest > Duration.toMillis(staleAfter)
  );
};

/** The next 03:30 in `zone` after `now`. */
export const nextRun = (now: DateTime.Utc, zone: DateTime.TimeZone) =>
  DateTime.makeUnsafe(Cron.next(Cron.parseUnsafe(dailyAt, zone), now));

/** Takes a backup, and on failure warns in the Log and holds one failure a day. A good backup withdraws an open one itself. */
export const attempt = Effect.gen(function* () {
  const infra = yield* Infra.Service;
  const log = yield* Log;
  const held = yield* Held;
  const { stateDir } = yield* ServerConfig;

  const failure = yield* infra.backup().pipe(
    Effect.map((backup) =>
      backup.integrity === "ok"
        ? undefined
        : "the copy failed its integrity check",
    ),
    Effect.catchTag("BackupFailed", (error) => Effect.succeed(error.message)),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.succeed(String(Cause.squash(cause))),
    ),
  );

  if (failure === undefined) return;

  yield* log.append({
    kind: "system",
    text: `The daily backup failed: ${failure}`,
    notable: true,
    level: "warn",
    coordinator: failureOwner,
  });

  const now = yield* DateTime.now;

  const today = (yield* held.list({
    coordinator: failureOwner,
    kinds: ["failure"],
    states: ["open"],
  })).some(
    (item) =>
      item.about.subject === failureSubject &&
      DateTime.toEpochMillis(now) - DateTime.toEpochMillis(item.createdAt) <
        Duration.toMillis(staleAfter),
  );

  if (!today)
    yield* held.hold({
      kind: "failure",
      coordinator: failureOwner,
      title: "The daily backup failed",
      summary: `The server's own backup couldn't be made: ${failure}. The backups folder is ${stateDir}/backups. Check the disk and the state folder; it tries again at 03:30 and when the server restarts.`,
      choices: [],
      about: { subject: failureSubject },
    });
});

/** The start-up check: a backup now when no good copy still on disk is less than 24 hours old. */
export const catchUp = Effect.gen(function* () {
  const infra = yield* Infra.Service;
  const now = yield* DateTime.now;

  const onDisk = yield* Effect.filter(
    (yield* infra.backups()).filter((backup) => backup.integrity === "ok"),
    (backup) =>
      locate(backup.id).pipe(
        Effect.as(true),
        Effect.catchTag("BackupNotFound", () => Effect.succeed(false)),
      ),
  );

  if (needsCatchUp(onDisk, now)) yield* attempt;
});

/**
 * Runs `run` at every 03:30 in `zone`, once per firing. The next one is
 * counted from the later of the firing and the clock after `run`: waking a
 * moment early never repeats it, and a suspend or clock jump across several
 * 03:30s takes one, not one for each.
 */
export const schedule = <E, R>(
  zone: DateTime.TimeZone,
  run: Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    let after = yield* DateTime.now;

    while (true) {
      const due = nextRun(after, zone);
      const now = yield* DateTime.now;

      yield* Effect.sleep(
        Duration.millis(
          Math.max(
            0,
            DateTime.toEpochMillis(due) - DateTime.toEpochMillis(now),
          ),
        ),
      );
      yield* run;

      after = DateTime.max(due, yield* DateTime.now);
    }
  });

/** The daily fiber, forked in the layer's scope: the start-up check, then 03:30 every day. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { zone } = yield* ServerConfig;

    const guarded = <R>(pass: Effect.Effect<void, never, R>) =>
      pass.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logError("The daily backup failed", cause),
        ),
      );

    yield* Effect.gen(function* () {
      yield* guarded(catchUp);
      yield* schedule(zone, guarded(attempt));
    }).pipe(Effect.forkScoped);
  }),
);
