/**
 * The Daily summary's pushes. A push is kept once per repository and last
 * commit, for 30 days, so recording one twice changes nothing but the line a
 * session gives it. Reading adds the webhooks' pushes by runs, for any a
 * record missed; tags aren't branches, so they're left out.
 */
import {
  type Add,
  type Landed,
  Push,
  type Since,
  type Whose,
} from "@upkeep/api/summary/Schema";
import { Service } from "@upkeep/api/summary/Service";
import { DateTime, Duration, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { RunId } from "@upkeep/api/ids";
import { ServerConfig } from "../store/Config.ts";

const keptFor = Duration.days(30);

const branchRef = "refs/heads/";

const decodePush = Schema.decodeUnknownSync(Push);

interface Row {
  readonly repo: string;
  readonly commit_sha: string;
  readonly branch: string | null;
  readonly first_sha: string | null;
  readonly run: string | null;
  readonly automation: string | null;
  readonly line: string | null;
  readonly visible: number | null;
  readonly whose: string | null;
  readonly updated: number | null;
  readonly at: string;
}

const toPush = (row: Row) =>
  decodePush({
    repo: row.repo,
    commit: row.commit_sha,
    at: row.at,
    ...(row.branch !== null && { branch: row.branch }),
    ...(row.first_sha !== null && { first: row.first_sha }),
    ...(row.run !== null && { run: row.run }),
    ...(row.automation !== null && { automation: row.automation }),
    ...(row.line !== null && { line: row.line }),
    ...(row.visible === 1 && { visible: true }),
    ...(row.whose !== null && { whose: row.whose }),
    ...(row.updated === 1 && { updated: true }),
  });

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const config = yield* ServerConfig;

    const keep = Effect.fnUntraced(function* (
      input: Add | Landed,
      own: {
        readonly run?: RunId;
        readonly line?: string;
        readonly visible?: boolean | undefined;
        readonly whose?: Whose;
        readonly updated?: boolean | undefined;
      },
    ) {
      const now = yield* DateTime.now;

      yield* Effect.gen(function* () {
        yield* sql`INSERT INTO summary_pushes (repo, commit_sha, branch, first_sha, run, line, visible, whose, updated, at)
          VALUES (${input.repo}, ${input.commit}, ${input.branch}, ${input.first ?? null},
            ${own.run ?? null}, ${own.line ?? null}, ${own.visible === true ? 1 : null},
            ${own.whose ?? null}, ${own.updated === true ? 1 : null},
            ${DateTime.formatIso(now)})
          ON CONFLICT (repo, commit_sha) DO UPDATE SET
            first_sha = COALESCE(first_sha, excluded.first_sha),
            run = COALESCE(run, excluded.run),
            line = COALESCE(excluded.line, line),
            visible = COALESCE(excluded.visible, visible),
            whose = COALESCE(whose, excluded.whose),
            updated = COALESCE(updated, excluded.updated)`;

        yield* sql`DELETE FROM summary_pushes
          WHERE at < ${DateTime.formatIso(DateTime.subtractDuration(now, keptFor))}`;
      }).pipe(Effect.orDie);
    });

    const add = Effect.fn("Summary.add")(function* (input: Add) {
      yield* keep(input, { line: input.line, visible: input.visible });
    });

    const record = Effect.fn("Summary.record")(function* (input: Landed) {
      yield* keep(input, {
        run: input.run,
        whose: input.whose,
        updated: input.updated,
        ...(input.visible !== undefined && { visible: input.visible }),
      });
    });

    const since = Effect.fn("Summary.since")(function* (input: Since) {
      const from = DateTime.formatIso(input.since);
      const until = yield* DateTime.now;

      const rows = yield* sql<Row>`
        WITH found AS (
          SELECT repo, commit_sha, branch, first_sha, run, line, visible, whose, updated, at
          FROM summary_pushes WHERE at > ${from}
          UNION ALL
          SELECT repo, sha, substr(ref, ${branchRef.length + 1}), NULL, made_by, NULL, NULL, NULL, NULL, min(received_at)
          FROM github_events AS e
          WHERE event = 'push' AND made_by IS NOT NULL AND sha IS NOT NULL
            AND ref LIKE ${`${branchRef}%`}
            AND NOT EXISTS (SELECT 1 FROM summary_pushes AS p
              WHERE p.repo = e.repo AND p.commit_sha = e.sha)
          GROUP BY repo, sha
          HAVING min(received_at) > ${from}
        )
        SELECT found.*, COALESCE(
          (SELECT automation FROM runs WHERE id = found.run),
          (SELECT automation FROM run_recent WHERE run = found.run),
          (SELECT automation FROM log_entries
            WHERE run = found.run AND automation IS NOT NULL LIMIT 1)
        ) AS automation
        FROM found
        WHERE found.whose IS NULL OR found.whose = 'automatic'
          OR (found.whose = 'rewrite' AND found.updated = 1)
        ORDER BY at, repo`.pipe(Effect.orDie);

      return {
        until,
        day: DateTime.formatIsoDate(DateTime.setZone(until, config.zone)),
        publicUrl: config.publicUrl,
        pushes: rows.map(toPush),
      };
    });

    return Service.of({ add, record, since });
  }),
);
