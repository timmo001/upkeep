/**
 * The work-time calendar, for the gate and the dashboard: his hours from
 * `Settings.workTime` in the server's zone, read through Infra on each call
 * so a change counts at once, and his leave from an optional command
 * (`UPKEEP_WORK_TIME_COMMAND`, on his machines `dot work-time`, which prints
 * `{"work": boolean}`). Its answer is cached for 10 minutes; with no command,
 * or when it fails, only the hours count, and a failure writes a `warn`
 * `system` row at most once an hour.
 */
import * as Infra from "@upkeep/api/infra/Service";
import * as Log from "@upkeep/api/log/Service";
import type { WorkTimeStatus } from "@upkeep/api/runs/Schema";
import {
  Clock,
  Config,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Ref,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { ServerConfig } from "../store/Config.ts";
import { localDay, type WorkTime, workTime } from "./schedule.ts";

export class WorkTimeCalendar extends Context.Service<
  WorkTimeCalendar,
  {
    readonly current: Effect.Effect<WorkTime>;
    /** Whether now is work time, whether he's away, and when that next changes: `runs.workTime` answers it. */
    readonly status: Effect.Effect<WorkTimeStatus>;
  }
>()("@upkeep/server/runs/WorkTimeCalendar") {}

const Leave = Schema.fromJsonString(Schema.Struct({ work: Schema.Boolean }));

const decodeLeave = Schema.decodeUnknownEffect(Leave);

const answerFor = Duration.minutes(10);
const warnEvery = Duration.hours(1);

/** The command exited non-zero, so whatever it printed isn't an answer. */
class CommandFailed extends Schema.TaggedError<CommandFailed>()(
  "CommandFailed",
  { code: Schema.Number },
) {}

/** The calendar with leave from `command`, or hours only without one. */
export const layerFrom = (command: string | undefined) =>
  Layer.effect(
    WorkTimeCalendar,
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const log = yield* Log.Service;
      const { zone } = yield* ServerConfig;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const lastWarned = yield* Ref.make<number | undefined>(undefined);

      const ask = Effect.gen(function* () {
        const [program, ...args] = (command ?? "").trim().split(/\s+/);

        if (program === undefined || program === "") return false;

        const output = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make(program, args),
            );

            const [stdout, , code] = yield* Effect.all(
              [
                Stream.mkString(Stream.decodeText(handle.stdout)),
                Stream.runDrain(handle.stderr),
                handle.exitCode,
              ],
              { concurrency: "unbounded" },
            );

            if (code !== 0) return yield* new CommandFailed({ code });

            return stdout;
          }),
        );

        const answer = yield* decodeLeave(output);

        return !answer.work;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const before = yield* Ref.get(lastWarned);

            if (
              before === undefined ||
              now - before >= Duration.toMillis(warnEvery)
            ) {
              yield* Ref.set(lastWarned, now);

              yield* log.append({
                kind: "system",
                text: `The work-time command failed, so only the user's hours count: ${String(cause).slice(0, 200)}`,
                notable: true,
                level: "warn",
              });
            }

            return false;
          }),
        ),
      );

      const away =
        command === undefined
          ? Effect.succeed(false)
          : yield* Effect.cachedWithTTL(ask, answerFor);

      // The command also answers false outside work hours, so its false is
      // only leave while the hours alone say it's work time.
      const calendarAt = (now: DateTime.Utc) =>
        Effect.gen(function* () {
          const settings = yield* infra.settings();
          const hours = workTime(settings.workTime, zone);
          const onLeave = hours.allows("work-time", now) && (yield* away);

          return {
            onLeave,
            calendar: workTime(
              settings.workTime,
              zone,
              onLeave ? localDay(now, zone) : undefined,
            ),
          };
        });

      const current = DateTime.now.pipe(
        Effect.flatMap(calendarAt),
        Effect.map(({ calendar }) => calendar),
      );

      const status = Effect.gen(function* () {
        const now = yield* DateTime.now;
        const { onLeave, calendar } = yield* calendarAt(now);
        const working = calendar.allows("work-time", now);

        return {
          workTime: working,
          away: onLeave,
          changesAt: calendar.next(working ? "overnight" : "work-time", now),
        };
      });

      return WorkTimeCalendar.of({ current, status });
    }),
  );

/** The calendar with the command `UPKEEP_WORK_TIME_COMMAND` names, if it names one. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const command = yield* Config.option(
      Config.String("UPKEEP_WORK_TIME_COMMAND"),
    );

    return layerFrom(Option.getOrUndefined(command));
  }),
);
