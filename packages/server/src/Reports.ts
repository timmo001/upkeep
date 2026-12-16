/**
 * Reports' part of the store: configured report definitions (structured
 * scanners and agent reports), their saved run entries and history, and the
 * latest run timestamp per report for the dynamic cron scheduler.
 */
import { Api, Domain, Reports } from "@upkeep/api";
import { Clock, Effect, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";

/** A database or decoding failure in the reports store. */
export class ReportsError extends Schema.TaggedError<ReportsError>()(
  "ReportsError",
  { cause: Schema.Defect() },
) {}

/** Tables holding report configurations and their saved run entries. */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE report_definitions (
      id TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE report_entries (
      id TEXT PRIMARY KEY,
      report_id TEXT NOT NULL REFERENCES report_definitions (id) ON DELETE CASCADE,
      run_id TEXT,
      at INTEGER NOT NULL,
      headline TEXT NOT NULL,
      summary TEXT,
      summary_model TEXT,
      markdown TEXT NOT NULL,
      data TEXT,
      snapshot TEXT,
      inbox_thread TEXT,
      inbox_message TEXT
    )
  `;
  yield* sql`
    CREATE INDEX report_entries_report_at ON report_entries (report_id, at DESC)
  `;
});

const decodeDefinitionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Reports.ReportDefinition),
);

const decodeCommandJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Domain.Command),
);

const EntrySummaryRow = Schema.Struct({
  id: Schema.String,
  reportId: Reports.ReportId,
  runId: Schema.NullOr(Schema.String),
  at: Schema.Finite,
  headline: Schema.String,
  summary: Schema.NullOr(Schema.String),
  summaryModel: Schema.NullOr(Schema.String),
  inboxThread: Schema.NullOr(Schema.String),
  inboxMessage: Schema.NullOr(Schema.String),
});

const EntryRow = Schema.Struct({
  ...EntrySummaryRow.fields,
  markdown: Schema.String,
  data: Schema.NullOr(Schema.String),
  snapshot: Schema.NullOr(Schema.String),
});

const decodeEntrySummaries = Schema.decodeUnknownEffect(
  Schema.Array(EntrySummaryRow),
);

const decodeEntry = Schema.decodeUnknownEffect(EntryRow);

/** How many past entries `get` lists in a report's history selector. */
const historyLimit = 50;

export interface ReportsStore {
  /** Every configured report with its latest run summary and active run state. */
  readonly list: () => Effect.Effect<
    ReadonlyArray<Reports.ReportOverview>,
    ReportsError
  >;
  /** Every configured report definition, for the dynamic cron scheduler. */
  readonly definitions: () => Effect.Effect<
    ReadonlyArray<Reports.ReportDefinition>,
    ReportsError
  >;
  /** One report's definition, selected (or latest) entry and run history. */
  readonly get: (
    id: Reports.ReportId,
    entryId?: string,
  ) => Effect.Effect<Reports.ReportDetail, Api.ReportNotFound | ReportsError>;
  /** Create a new report configuration, validating its schedule and sections. */
  readonly create: (
    input: Reports.ReportCreate,
  ) => Effect.Effect<
    Reports.ReportDefinition,
    Api.ReportExists | Api.ReportInvalid | ReportsError
  >;
  /** Update an existing report configuration, validating the resulting definition. */
  readonly update: (
    id: Reports.ReportId,
    input: Reports.ReportUpdate,
  ) => Effect.Effect<
    Reports.ReportDefinition,
    Api.ReportNotFound | Api.ReportInvalid | ReportsError
  >;
  /** Delete a report configuration and all of its saved entries. */
  readonly remove: (
    id: Reports.ReportId,
  ) => Effect.Effect<void, Api.ReportNotFound | ReportsError>;
  /** Read a report's definition and latest run context for a worker run. */
  readonly context: (
    id: Reports.ReportId,
  ) => Effect.Effect<
    Reports.WorkerReportContext,
    Api.ReportNotFound | ReportsError
  >;
  /** Save a completed report entry from a worker run. */
  readonly putEntry: (
    id: Reports.ReportId,
    entry: Reports.PutReportEntry,
  ) => Effect.Effect<
    Reports.ReportEntrySummary,
    Api.ReportNotFound | ReportsError
  >;
  /** Latest queued_at timestamp per report ID for `job = 'report'`, for scheduling. */
  readonly latestRunAt: () => Effect.Effect<
    ReadonlyMap<string, number>,
    ReportsError
  >;
}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  const failed = (cause: unknown) => new ReportsError({ cause });

  const loadDefinition = Effect.fn("Reports.loadDefinition")(function* (
    id: Reports.ReportId,
  ) {
    const rows = yield* sql<{ body: string }>`
      SELECT body FROM report_definitions WHERE id = ${id}
    `.pipe(Effect.mapError(failed));

    const row = rows[0];

    if (row === undefined) return yield* new Api.ReportNotFound({ id });

    return yield* decodeDefinitionJson(row.body).pipe(Effect.mapError(failed));
  });

  const activeRunsByReport = Effect.fn("Reports.activeRunsByReport")(
    function* () {
      const rows = yield* sql<{ id: string; command: string | null }>`
        SELECT id, command
        FROM runs
        WHERE job = 'report' AND state IN ('queued', 'running')
        ORDER BY queued_at DESC
      `.pipe(Effect.mapError(failed));

      const map = new Map<string, string>();

      for (const row of rows) {
        if (row.command === null) continue;

        const command = yield* decodeCommandJson(row.command).pipe(
          Effect.option,
        );

        if (
          Option.isSome(command) &&
          command.value.kind === "report" &&
          !map.has(command.value.reportId)
        ) {
          map.set(command.value.reportId, row.id);
        }
      }

      return map;
    },
  );

  const definitions = Effect.fn("Reports.definitions")(function* () {
    const rows = yield* sql<{ body: string }>`
      SELECT body FROM report_definitions ORDER BY id ASC
    `.pipe(Effect.mapError(failed));

    return yield* Effect.forEach(rows, (row) =>
      decodeDefinitionJson(row.body).pipe(Effect.mapError(failed)),
    );
  });

  const list = Effect.fn("Reports.list")(function* () {
    const defs = yield* definitions();
    const active = yield* activeRunsByReport();

    const countRows = yield* sql<{ reportId: string; total: number }>`
      SELECT report_id, COUNT(*) AS total
      FROM report_entries
      GROUP BY report_id
    `.pipe(Effect.mapError(failed));

    const counts = new Map(countRows.map((row) => [row.reportId, row.total]));

    const latestRows = yield* sql`
      SELECT e.id, e.report_id, e.run_id, e.at, e.headline, e.summary,
             e.summary_model, e.inbox_thread, e.inbox_message
      FROM report_entries e
      INNER JOIN (
        SELECT report_id, MAX(at) AS max_at
        FROM report_entries
        GROUP BY report_id
      ) latest ON e.report_id = latest.report_id AND e.at = latest.max_at
    `.pipe(Effect.flatMap(decodeEntrySummaries), Effect.mapError(failed));

    const latestByReport = new Map<string, Reports.ReportEntrySummary>();

    for (const entry of latestRows) {
      if (!latestByReport.has(entry.reportId)) {
        latestByReport.set(entry.reportId, entry);
      }
    }

    return defs
      .map((definition): Reports.ReportOverview => ({
        definition,
        latest: latestByReport.get(definition.id) ?? null,
        activeRun: active.get(definition.id) ?? null,
        runCount: counts.get(definition.id) ?? 0,
      }))
      .toSorted((a, b) => a.definition.title.localeCompare(b.definition.title));
  });

  const get = Effect.fn("Reports.get")(function* (
    id: Reports.ReportId,
    entryId?: string,
  ) {
    const definition = yield* loadDefinition(id);
    const active = yield* activeRunsByReport();

    const history = yield* sql`
      SELECT id, report_id, run_id, at, headline, summary, summary_model,
             inbox_thread, inbox_message
      FROM report_entries
      WHERE report_id = ${id}
      ORDER BY at DESC
      LIMIT ${historyLimit}
    `.pipe(Effect.flatMap(decodeEntrySummaries), Effect.mapError(failed));

    const targetId = entryId ?? history[0]?.id;
    let entry: Reports.ReportEntry | null = null;

    if (targetId !== undefined) {
      const rows = yield* sql`
        SELECT id, report_id, run_id, at, headline, summary, summary_model,
               markdown, data, snapshot, inbox_thread, inbox_message
        FROM report_entries
        WHERE id = ${targetId} AND report_id = ${id}
      `.pipe(Effect.mapError(failed));

      if (rows[0] !== undefined) {
        entry = yield* decodeEntry(rows[0]).pipe(Effect.mapError(failed));
      }
    }

    return {
      definition,
      entry,
      history,
      activeRun: active.get(id) ?? null,
    } satisfies Reports.ReportDetail;
  });

  const create = Effect.fn("Reports.create")(function* (
    input: Reports.ReportCreate,
  ) {
    const existing = yield* sql<{ id: string }>`
      SELECT id FROM report_definitions WHERE id = ${input.id}
    `.pipe(Effect.mapError(failed));

    if (existing.length > 0)
      return yield* new Api.ReportExists({ id: input.id });

    const now = yield* Clock.currentTimeMillis;

    const definition: Reports.ReportDefinition = {
      id: input.id,
      title: input.title.trim(),
      description:
        input.description === undefined || input.description === null
          ? null
          : input.description.trim() || null,
      kind: input.kind,
      schedule:
        input.schedule === undefined || input.schedule === null
          ? null
          : input.schedule.trim() || null,
      enabled: input.enabled ?? true,
      inbox: input.inbox ?? { enabled: true },
      repos: input.repos ?? [],
      prompt:
        input.prompt === undefined || input.prompt === null
          ? null
          : input.prompt,
      model:
        input.model === undefined || input.model === null
          ? null
          : input.model.trim() || null,
      sections: input.sections ?? [],
      summary: input.summary ?? true,
      createdAt: now,
      updatedAt: now,
    };

    const problems = Reports.reportProblems(definition);

    if (problems.length > 0) {
      return yield* new Api.ReportInvalid({ problems: [...problems] });
    }

    yield* sql`
      INSERT INTO report_definitions (id, body, created_at, updated_at)
      VALUES (${definition.id}, ${JSON.stringify(definition)}, ${now}, ${now})
    `.pipe(Effect.mapError(failed));

    return definition;
  });

  const update = Effect.fn("Reports.update")(function* (
    id: Reports.ReportId,
    input: Reports.ReportUpdate,
  ) {
    const current = yield* loadDefinition(id);
    const now = yield* Clock.currentTimeMillis;

    const next: Reports.ReportDefinition = {
      ...current,
      title: input.title === undefined ? current.title : input.title.trim(),
      description:
        input.description === undefined
          ? current.description
          : input.description === null
            ? null
            : input.description.trim() || null,
      kind: input.kind ?? current.kind,
      schedule:
        input.schedule === undefined
          ? current.schedule
          : input.schedule === null
            ? null
            : input.schedule.trim() || null,
      enabled: input.enabled ?? current.enabled,
      inbox: input.inbox ?? current.inbox,
      repos: input.repos ?? current.repos,
      prompt: input.prompt === undefined ? current.prompt : input.prompt,
      model:
        input.model === undefined
          ? current.model
          : input.model === null
            ? null
            : input.model.trim() || null,
      sections: input.sections ?? current.sections,
      summary: input.summary ?? current.summary,
      updatedAt: now,
    };

    const problems = Reports.reportProblems(next);

    if (problems.length > 0) {
      return yield* new Api.ReportInvalid({ problems: [...problems] });
    }

    yield* sql`
      UPDATE report_definitions
      SET body = ${JSON.stringify(next)}, updated_at = ${now}
      WHERE id = ${id}
    `.pipe(Effect.mapError(failed));

    return next;
  });

  const remove = Effect.fn("Reports.remove")(function* (id: Reports.ReportId) {
    yield* loadDefinition(id);
    yield* sql`DELETE FROM report_entries WHERE report_id = ${id}`.pipe(
      Effect.mapError(failed),
    );
    yield* sql`DELETE FROM report_definitions WHERE id = ${id}`.pipe(
      Effect.mapError(failed),
    );
  });

  const context = Effect.fn("Reports.context")(function* (
    id: Reports.ReportId,
  ) {
    const definition = yield* loadDefinition(id);

    const rows = yield* sql`
      SELECT id, report_id, run_id, at, headline, summary, summary_model,
             markdown, data, snapshot, inbox_thread, inbox_message
      FROM report_entries
      WHERE report_id = ${id}
      ORDER BY at DESC
      LIMIT 1
    `.pipe(Effect.mapError(failed));

    const lastRow =
      rows[0] === undefined
        ? null
        : yield* decodeEntry(rows[0]).pipe(Effect.mapError(failed));

    return {
      definition,
      last:
        lastRow === null
          ? null
          : {
              id: lastRow.id,
              at: lastRow.at,
              headline: lastRow.headline,
              markdown: lastRow.markdown,
              snapshot: lastRow.snapshot,
              inboxThread: lastRow.inboxThread,
              inboxMessage: lastRow.inboxMessage,
            },
    } satisfies Reports.WorkerReportContext;
  });

  const putEntry = Effect.fn("Reports.putEntry")(function* (
    id: Reports.ReportId,
    entry: Reports.PutReportEntry,
  ) {
    yield* loadDefinition(id);

    const entryId = yield* random.ulid;
    const inboxThread = entry.inboxThread ?? null;
    const inboxMessage = entry.inboxMessage ?? null;

    yield* sql`
      INSERT INTO report_entries (
        id, report_id, run_id, at, headline, summary, summary_model,
        markdown, data, snapshot, inbox_thread, inbox_message
      ) VALUES (
        ${entryId}, ${id}, ${entry.runId}, ${entry.at}, ${entry.headline},
        ${entry.summary}, ${entry.summaryModel}, ${entry.markdown},
        ${entry.data}, ${entry.snapshot}, ${inboxThread}, ${inboxMessage}
      )
    `.pipe(Effect.mapError(failed));

    return {
      id: entryId,
      reportId: id,
      runId: entry.runId,
      at: entry.at,
      headline: entry.headline,
      summary: entry.summary,
      summaryModel: entry.summaryModel,
      inboxThread,
      inboxMessage,
    } satisfies Reports.ReportEntrySummary;
  });

  const latestRunAt = Effect.fn("Reports.latestRunAt")(function* () {
    const rows = yield* sql<{ command: string | null; queuedAt: number }>`
      SELECT command, queued_at
      FROM runs
      WHERE job = 'report'
      ORDER BY queued_at DESC
    `.pipe(Effect.mapError(failed));

    const latest = new Map<string, number>();

    for (const row of rows) {
      if (row.command === null) continue;

      const command = yield* decodeCommandJson(row.command).pipe(Effect.option);

      if (
        Option.isSome(command) &&
        command.value.kind === "report" &&
        !latest.has(command.value.reportId)
      ) {
        latest.set(command.value.reportId, row.queuedAt);
      }
    }

    return latest;
  });

  return {
    list,
    definitions,
    get,
    create,
    update,
    remove,
    context,
    putEntry,
    latestRunAt,
  } satisfies ReportsStore;
});
