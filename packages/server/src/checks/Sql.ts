/**
 * The Checks service over the store: `layerSql`, the one implementation. It
 * owns the `checks` table and an in-process `PubSub` of every check as it
 * starts and ends, which Live builds its running checks from. A scoped fiber
 * sweeps hourly: it fails a check that never reported back and prunes old
 * finished ones.
 */
import {
  Check,
  type CheckFilter,
  CheckNotFound,
  type FinishCheck,
  type FreshQuery,
  Freshness,
  Ran,
  type StartCheck,
} from "@upkeep/api/checks/Schema";
import { Service } from "@upkeep/api/checks/Service";
import { CheckId } from "@upkeep/api/ids";
import { Settings } from "@upkeep/api/infra/Schema";
import { Service as Log } from "@upkeep/api/log/Service";
import {
  DateTime,
  Duration,
  Effect,
  Layer,
  PubSub,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { newId } from "../store/ids.ts";
import { fresh } from "./fresh.ts";

interface Row {
  readonly id: string;
  readonly key: string;
  readonly repo: string;
  readonly commit_sha: string;
  readonly name: string;
  readonly kind: string;
  readonly speed: string;
  readonly inputs: string;
  readonly ran: string;
  readonly ran_session: string | null;
  readonly state: string;
  readonly summary: string;
  readonly started_at: string;
  readonly ended_at: string | null;
}

const ranJson = Schema.fromJsonString(Ran);
const encodeRan = Schema.encodeSync(ranJson);
const decodeCheck = Schema.decodeUnknownSync(Check);
const decodeCheckId = Schema.decodeUnknownSync(CheckId);

/** The one setting `fresh` reads, from the row Infra keeps. */
const decodeCiChecks = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ ciChecks: Settings.fields.ciChecks })),
);

/** A check run by an automation or by CI, not in an agent's session. */
const isOutsideSession = Ran.isAnyOf(["Run", "Ci"]);

const toCheck = (row: Row): Check => {
  const base = {
    id: row.id,
    repo: row.repo,
    commit: row.commit_sha,
    name: row.name,
    kind: row.kind,
    speed: row.speed,
    inputs: row.inputs,
    ran: JSON.parse(row.ran),
    state: row.state,
    summary: row.summary,
    startedAt: row.started_at,
  };

  return decodeCheck(
    row.ended_at === null ? base : { ...base, endedAt: row.ended_at },
  );
};

const abandonedAfter = Duration.hours(6);
const keptFor = Duration.days(30);
const sweepEvery = Duration.hours(1);

export const layerSql = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const log = yield* Log;

    const pubsub = yield* Effect.acquireRelease(
      PubSub.unbounded<Check>(),
      PubSub.shutdown,
    );

    const byId = (id: string) =>
      sql<Row>`SELECT * FROM checks WHERE id = ${id}`.pipe(
        Effect.map((rows) => rows[0]),
      );

    const start = Effect.fn("Checks.start")(function* (input: StartCheck) {
      const started = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing =
              yield* sql<Row>`SELECT * FROM checks WHERE key = ${input.key}`;

            const row = existing[0];

            if (row !== undefined)
              return { check: toCheck(row), created: false };

            const id = yield* newId("chk");
            const startedAt = DateTime.formatIso(yield* DateTime.now);

            const ranSession = Ran.guards.Session(input.ran)
              ? input.ran.session
              : null;

            yield* sql`INSERT INTO checks (id, key, repo, commit_sha, name, kind, speed, inputs, ran, ran_session, state, summary, started_at)
              VALUES (${id}, ${input.key}, ${input.repo}, ${input.commit}, ${input.name}, ${input.kind}, ${input.speed}, ${input.inputs}, ${encodeRan(input.ran)}, ${ranSession}, 'running', '', ${startedAt})`;

            const inserted = yield* byId(id);

            if (inserted === undefined) {
              return yield* Effect.die(`Check ${id} vanished after its insert`);
            }

            return { check: toCheck(inserted), created: true };
          }),
        )
        .pipe(Effect.orDie);

      if (started.created) yield* PubSub.publish(pubsub, started.check);

      return started.check;
    });

    const finish = Effect.fn("Checks.finish")(function* (input: FinishCheck) {
      const finished = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const row = yield* byId(input.check);

            if (row === undefined) {
              return yield* new CheckNotFound({ check: input.check });
            }

            if (row.state !== "running") {
              return { check: toCheck(row), changed: false };
            }

            const endedAt = DateTime.formatIso(yield* DateTime.now);

            yield* sql`UPDATE checks SET state = ${input.passed ? "passed" : "failed"}, summary = ${input.summary}, ended_at = ${endedAt}
              WHERE id = ${input.check}`;

            const updated = yield* byId(input.check);

            if (updated === undefined) {
              return yield* Effect.die(
                `Check ${input.check} vanished after its update`,
              );
            }

            return { check: toCheck(updated), changed: true };
          }),
        )
        .pipe(Effect.catchTag("SqlError", Effect.die));

      if (!finished.changed) return finished.check;

      const { check } = finished;

      yield* log.append({
        kind: "check",
        text: input.passed
          ? `${check.name} on ${check.repo}@${check.commit.slice(0, 7)} passed`
          : `${check.name} on ${check.repo}@${check.commit.slice(0, 7)} failed: ${input.summary.slice(0, 120)}`,
        notable:
          !input.passed ||
          check.speed === "full" ||
          isOutsideSession(check.ran),
        level: input.passed ? "info" : "warn",
        check: check.id,
      });

      yield* PubSub.publish(pubsub, check);

      return check;
    });

    const freshness = Effect.fn("Checks.fresh")(function* (
      query: FreshQuery,
    ): Effect.fn.Return<Freshness> {
      const rows =
        yield* sql<Row>`SELECT * FROM checks WHERE repo = ${query.repo} AND commit_sha = ${query.commit}`.pipe(
          Effect.orDie,
        );

      // Read on every question, so a save counts at once
      const [saved] = yield* sql<{
        readonly value: string;
      }>`SELECT value FROM settings WHERE key = 'settings'`.pipe(Effect.orDie);

      const ciChecks =
        saved === undefined ? undefined : decodeCiChecks(saved.value).ciChecks;

      const now = yield* DateTime.now;
      const answer = fresh(query, rows.map(toCheck), now, ciChecks);

      if (Freshness.guards.Fresh(answer) && query.session !== undefined) {
        yield* log.append({
          kind: "check",
          text: `Skipped ${query.name}: fresh from ${answer.check.id}`,
          notable: false,
          level: "info",
          check: answer.check.id,
        });
      }

      return answer;
    });

    const list = Effect.fn("Checks.list")(function* (filter: CheckFilter) {
      if (filter.states?.length === 0) return [];

      const conditions = [
        ...(filter.repo === undefined ? [] : [sql`repo = ${filter.repo}`]),
        ...(filter.commit === undefined
          ? []
          : [sql`commit_sha = ${filter.commit}`]),
        ...(filter.states === undefined
          ? []
          : [sql.in("state", filter.states)]),
      ];

      const limit = Math.min(200, Math.max(1, filter.limit));

      const rows =
        yield* sql<Row>`SELECT * FROM checks WHERE ${sql.and(conditions)}
        ORDER BY started_at DESC, id DESC LIMIT ${limit}`.pipe(Effect.orDie);

      return rows.map(toCheck);
    });

    const sweep = Effect.gen(function* () {
      const now = yield* DateTime.now;

      const abandoned = DateTime.formatIso(
        DateTime.subtractDuration(now, abandonedAfter),
      );

      const cutoff = DateTime.formatIso(
        DateTime.subtractDuration(now, keptFor),
      );

      const stuck = yield* sql<{
        readonly id: string;
      }>`SELECT id FROM checks WHERE state = 'running' AND started_at < ${abandoned}`;

      for (const row of stuck) {
        yield* finish({
          check: decodeCheckId(row.id),
          passed: false,
          summary: "Never reported back",
        }).pipe(Effect.ignore);
      }

      yield* sql`DELETE FROM checks
        WHERE state != 'running' AND ended_at < ${cutoff}
          AND id NOT IN (
            SELECT id FROM (
              SELECT id, ROW_NUMBER() OVER (PARTITION BY repo, name ORDER BY started_at DESC, id DESC) AS position
              FROM checks WHERE state != 'running'
            ) WHERE position = 1
          )`;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("The checks sweep failed", cause),
      ),
    );

    yield* sweep.pipe(
      Effect.repeat(Schedule.spaced(sweepEvery)),
      Effect.forkScoped,
    );

    return Service.of({
      start,
      finish,
      fresh: freshness,
      list,
      changes: () => Stream.fromPubSub(pubsub),
    });
  }),
);
