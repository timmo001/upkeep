/**
 * The server's own backups: one a day at 03:30 in its zone, and one at
 * start-up when the newest good copy is more than 24 hours old (a swap or a
 * restart across 03:30 would otherwise skip a day). `Infra.backup` does the
 * work and prunes to `backupsKept`, and runs one at a time, so these never
 * overlap a manual backup. A failed one (the copy couldn't be made, or it
 * failed its own check) is a warning in the Log and one failure held for
 * Upkeep, at most once a day; a good one withdraws it. Nothing here stops the
 * server. The server has no drain signal: a swap or restart interrupts this
 * fiber with the rest of the layer, and an interrupted backup removes its
 * partial copy.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import { CoordinatorId } from "@upkeep/api/ids";
import type { Backup } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Cause, Cron, DateTime, Duration, Effect, Layer } from "effect";
import { ServerConfig } from "../store/Config.ts";

const dailyAt = "30 3 * * *";
const staleAfter = Duration.hours(24);
const subject = "daily-backup";
const owner = CoordinatorId.make("upkeep");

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

/** Takes a backup, and on failure warns in the Log and holds one failure a day; on success withdraws an open one. */
export const attempt = Effect.gen(function* () {
  const infra = yield* Infra.Service;
  const log = yield* Log;
  const held = yield* Held;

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

  const open = (yield* held.list({
    coordinator: owner,
    kinds: ["failure"],
    states: ["open"],
  })).filter((item) => item.about.subject === subject);

  if (failure === undefined) {
    for (const item of open)
      yield* held.withdraw({ held: item.id }).pipe(Effect.ignore);

    return;
  }

  const title = `The daily backup failed: ${failure}`;

  yield* log.append({
    kind: "system",
    text: title,
    notable: true,
    level: "warn",
    coordinator: owner,
  });

  const now = yield* DateTime.now;

  const today = open.some(
    (item) =>
      DateTime.toEpochMillis(now) - DateTime.toEpochMillis(item.createdAt) <
      Duration.toMillis(staleAfter),
  );

  if (!today)
    yield* held.hold({
      kind: "failure",
      coordinator: owner,
      title,
      summary:
        "The server's own backup couldn't be made. Check the disk and the state folder; it tries again at 03:30 and when the server restarts.",
      choices: [],
      about: { subject },
    });
});

/** The start-up check: a backup now when the newest good copy is stale. */
export const catchUp = Effect.gen(function* () {
  const infra = yield* Infra.Service;
  const now = yield* DateTime.now;

  if (needsCatchUp(yield* infra.backups(), now)) yield* attempt;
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
        yield* guarded(attempt);

        // From the firing, not the clock, so waking a moment early never repeats it
        after = due;
      }
    }).pipe(Effect.forkScoped);
  }),
);
