/**
 * The Log service over SQLite: the one log every part writes to.
 *
 * What writers make notable (the rule `rollUp` relies on, for every part): a
 * run that failed, was held, changed or pushed something, was cancelled, or
 * ran by hand or as Try it; every coordinator message (`talk`); every wiki
 * landing, notice and verify stamp; a failed check or a full suite; work
 * created, handed over or done; a session started, ended or flagged;
 * settings changes. Everything else is written with `notable: false`, rolled
 * up into its day's counts and dropped after 7 days. Notable entries are kept
 * for good. This service doesn't judge wording or notability: it stores what
 * it's given, with the text made one line and capped.
 *
 * Retention: roll-ups a year, raw run logs 7 days (callers keep them only for
 * failed or needs-you runs), and a nightly fiber at 00:10 local time rolls up
 * yesterday and prunes. Needs-you is current state in Held, never a log row.
 */
import {
  Day,
  type DayFeed,
  Entry,
  EntryKind,
  type NewEntry,
  type Page,
  type Pruned,
  RawLog,
  RawLogGone,
  type RawRef,
  type Read,
  Report,
  ReportListing,
  ReportNotFound,
  type ReportRef,
  type Reports,
  Rollup,
} from "@upkeep/api/log/Schema";
import { Service } from "@upkeep/api/log/Service";
import { referenceReports, reportsIn } from "@upkeep/api/log/report";
import type { SearchQuery } from "@upkeep/api/search";
import {
  DateTime,
  Duration,
  Effect,
  Layer,
  PubSub,
  Schema,
  Stream,
} from "effect";
import { SqlClient, type Statement } from "effect/sql";
import { ServerConfig } from "../store/Config.ts";
import { newId } from "../store/ids.ts";
import { type Group, summarise } from "./rollup.ts";

interface EntryRow {
  readonly id: string;
  readonly key: string | null;
  readonly at: string;
  readonly day: string;
  readonly kind: string;
  readonly text: string;
  readonly notable: number;
  readonly level: string;
  readonly coordinator: string | null;
  readonly work: string | null;
  readonly run: string | null;
  readonly automation: string | null;
  readonly session: string | null;
  readonly message: string | null;
  readonly check_id: string | null;
  readonly wiki: string | null;
  readonly data: string | null;
}

interface RollupRow {
  readonly day: string;
  readonly coordinator: string;
  readonly counts: string;
  readonly text: string;
}

interface RawRow {
  readonly run: string;
  readonly text: string;
  readonly until: string;
}

interface ReportRow {
  readonly id: string;
  readonly run: string | null;
  readonly coordinator: string | null;
  readonly automation: string | null;
  readonly title: string;
  readonly markdown: string;
  readonly at: string;
}

const decodeReport = Schema.decodeUnknownSync(Report);

const decodeListing = Schema.decodeUnknownSync(ReportListing);

const refs = (row: ReportRow) =>
  present({
    run: row.run,
    coordinator: row.coordinator,
    automation: row.automation,
  });

const toReport = (row: ReportRow): Report =>
  decodeReport({
    id: row.id,
    title: row.title,
    markdown: row.markdown,
    at: row.at,
    ...refs(row),
  });

const toListing = (row: Omit<ReportRow, "markdown">) =>
  decodeListing({
    id: row.id,
    title: row.title,
    at: row.at,
    ...refs({ ...row, markdown: "" }),
  });

const maxText = 240;
const rawDays = 7;
const rollupDays = 365;
const nightlyMinutes = 10;

const decodeRawLog = Schema.decodeUnknownSync(RawLog);
const decodeKind = Schema.decodeUnknownSync(EntryKind);

const jsonData = Schema.fromJsonString(Schema.Json);
const encodeData = Schema.encodeSync(jsonData);

const jsonCounts = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Int),
);

const encodeCounts = Schema.encodeSync(jsonCounts);

/** An entry as stored, its `data` still JSON text. */
const decodeStoredEntry = Schema.decodeUnknownSync(
  Entry.mapFields((fields) => ({
    ...fields,
    data: Schema.optionalKey(jsonData),
  })),
);

/** A roll-up as stored, its `counts` still JSON text. */
const decodeStoredRollup = Schema.decodeUnknownSync(
  Rollup.mapFields((fields) => ({ ...fields, counts: jsonCounts })),
);

/** The fields that have a value: a stored null is an absent key. */
const present = (fields: Readonly<Record<string, string | null>>) =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== null),
  );

const oneLine = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  const characters = Array.from(line);

  return characters.length > maxText
    ? `${characters.slice(0, maxText - 1).join("")}…`
    : line;
};

const toEntry = (row: EntryRow): Entry =>
  decodeStoredEntry({
    id: row.id,
    at: row.at,
    kind: row.kind,
    text: row.text,
    notable: row.notable === 1,
    level: row.level,
    ...present({
      coordinator: row.coordinator,
      work: row.work,
      run: row.run,
      automation: row.automation,
      session: row.session,
      message: row.message,
      check: row.check_id,
      wiki: row.wiki,
      data: row.data,
    }),
  });

const toRollup = (row: RollupRow): Rollup =>
  decodeStoredRollup({
    day: row.day,
    counts: row.counts,
    text: row.text,
    ...present({
      coordinator: row.coordinator === "" ? null : row.coordinator,
    }),
  });

const clamp = (value: number, low: number, high: number) =>
  Math.min(Math.max(value, low), high);

const matches = (input: Read) => (entry: Entry) =>
  (input.coordinator === undefined ||
    entry.coordinator === input.coordinator) &&
  (input.work === undefined || entry.work === input.work) &&
  (input.run === undefined || entry.run === input.run) &&
  (input.kinds === undefined || input.kinds.includes(entry.kind)) &&
  (input.notableOnly !== true || entry.notable);

/** A match expression that reads each word literally, so no input is FTS syntax. */
const literalMatch = (text: string) =>
  text
    .replaceAll("\0", " ")
    .split(/\s+/)
    .filter((word) => word !== "")
    .map((word) => `"${word.replaceAll('"', '""')}"`)
    .join(" ");

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig;
  const entries = yield* PubSub.unbounded<Entry>();

  const localDay = (at: DateTime.DateTime) =>
    DateTime.formatIsoDate(DateTime.setZone(at, config.zone));

  const filters = (input: Read) => {
    const clauses: Array<Statement.Fragment> = [sql`1 = 1`];

    if (input.coordinator !== undefined) {
      clauses.push(sql`coordinator = ${input.coordinator}`);
    }

    if (input.work !== undefined) clauses.push(sql`work = ${input.work}`);

    if (input.run !== undefined) clauses.push(sql`run = ${input.run}`);

    if (input.kinds !== undefined) {
      clauses.push(
        input.kinds.length === 0 ? sql`1 = 0` : sql.in("kind", input.kinds),
      );
    }

    if (input.notableOnly === true) clauses.push(sql`notable = 1`);

    if (input.before !== undefined) clauses.push(sql`id < ${input.before}`);

    return clauses;
  };

  const rollupRows = (day: string) =>
    sql<RollupRow>`SELECT * FROM log_rollups WHERE day = ${day} ORDER BY coordinator`.pipe(
      Effect.map((rows) => rows.map(toRollup)),
    );

  const forCoordinator = (
    rows: ReadonlyArray<Rollup>,
    coordinator: Day["coordinator"],
  ) =>
    coordinator === undefined
      ? rows
      : rows.filter((row) => row.coordinator === coordinator);

  const append = Effect.fn("Log.append")(function* (input: NewEntry) {
    // A run's reports are kept in `log_reports`, once, so the dashboard can open them; the entry's own data holds only each one's reference and link
    const data =
      input.kind === "run" && input.data !== undefined
        ? referenceReports(input.data, config.publicUrl)
        : input.data;

    const written = yield* sql.withTransaction(
      Effect.gen(function* () {
        if (input.key !== undefined) {
          const [existing] = yield* sql<EntryRow>`
            SELECT * FROM log_entries WHERE key = ${input.key}`;

          if (existing !== undefined)
            return { entry: toEntry(existing), created: false };
        }

        const id = yield* newId("log");
        const at = input.at ?? (yield* DateTime.now);

        const row: EntryRow = {
          id,
          key: input.key ?? null,
          at: DateTime.formatIso(at),
          day: localDay(at),
          kind: input.kind,
          text: oneLine(input.text),
          notable: input.notable ? 1 : 0,
          level: input.level,
          coordinator: input.coordinator ?? null,
          work: input.work ?? null,
          run: input.run ?? null,
          automation: input.automation ?? null,
          session: input.session ?? null,
          message: input.message ?? null,
          check_id: input.check ?? null,
          wiki: input.wiki ?? null,
          data: data === undefined ? null : encodeData(data),
        };

        yield* sql`INSERT INTO log_entries (
          id, key, at, day, kind, text, notable, level, coordinator, work, run,
          automation, session, message, check_id, wiki, data
        ) VALUES (
          ${row.id}, ${row.key}, ${row.at}, ${row.day}, ${row.kind}, ${row.text},
          ${row.notable}, ${row.level}, ${row.coordinator}, ${row.work}, ${row.run},
          ${row.automation}, ${row.session}, ${row.message}, ${row.check_id},
          ${row.wiki}, ${row.data}
        )`;

        if (input.notable) {
          yield* sql`INSERT INTO log_search (text, entry) VALUES (${row.text}, ${row.id})`;
        }

        for (const report of input.kind === "run" ? reportsIn(input.data) : [])
          yield* sql`INSERT OR REPLACE INTO log_reports
            (id, run, coordinator, automation, title, markdown, at)
            VALUES (${report.id}, ${row.run}, ${row.coordinator}, ${row.automation},
              ${report.title}, ${report.markdown}, ${row.at})`;

        return { entry: toEntry(row), created: true };
      }),
    );

    if (written.created) yield* PubSub.publish(entries, written.entry);

    return written.entry;
  }, Effect.orDie);

  const read = Effect.fn("Log.read")(function* (input: Read) {
    const limit = clamp(input.limit, 1, 200);

    const rows = yield* sql<EntryRow>`
      SELECT * FROM log_entries WHERE ${sql.and(filters(input))}
      ORDER BY id DESC LIMIT ${limit + 1}`;

    const entriesOnPage = rows.slice(0, limit).map(toEntry);
    const last = entriesOnPage.at(-1);

    const page: Page =
      rows.length > limit && last !== undefined
        ? { entries: entriesOnPage, next: last.id }
        : { entries: entriesOnPage };

    return page;
  }, Effect.orDie);

  const day = Effect.fn("Log.day")(function* (input: Day) {
    const rollups = yield* rollupRows(input.day);

    const mine =
      input.coordinator === undefined
        ? sql`1 = 1`
        : sql`coordinator = ${input.coordinator}`;

    const notable = yield* sql<EntryRow>`
      SELECT * FROM log_entries
      WHERE day = ${input.day} AND notable = 1 AND ${mine}
      ORDER BY at, id`;

    return {
      day: input.day,
      rollups: forCoordinator(rollups, input.coordinator),
      notable: notable.map(toEntry),
    } satisfies DayFeed;
  }, Effect.orDie);

  const rollUp = Effect.fn("Log.rollUp")(function* (input: Day) {
    const rows = yield* sql.withTransaction(
      Effect.gen(function* () {
        const existing = yield* rollupRows(input.day);

        if (existing.length > 0) return existing;

        if (input.day >= localDay(yield* DateTime.now)) return existing;

        const groups = yield* sql<{
          readonly coordinator: string | null;
          readonly kind: string;
          readonly automation: string | null;
          readonly count: number;
        }>`
          SELECT coordinator, kind, automation, count(*) AS count
          FROM log_entries WHERE day = ${input.day} AND notable = 0
          GROUP BY coordinator, kind, automation`;

        const summaries = summarise(
          groups.map((group): Group => ({
            coordinator: group.coordinator ?? undefined,
            kind: decodeKind(group.kind),
            automation: group.automation ?? undefined,
            count: group.count,
          })),
        );

        for (const summary of summaries) {
          yield* sql`
            INSERT INTO log_rollups (day, coordinator, counts, text)
            VALUES (${input.day}, ${summary.coordinator ?? ""},
              ${encodeCounts(summary.counts)}, ${summary.text})
            ON CONFLICT (day, coordinator) DO NOTHING`;
        }

        return yield* rollupRows(input.day);
      }),
    );

    return forCoordinator(rows, input.coordinator);
  }, Effect.orDie);

  const keepRaw = Effect.fn("Log.keepRaw")(function* (input: RawLog) {
    yield* sql`
      INSERT INTO log_raw (run, text, until)
      VALUES (${input.run}, ${input.text}, ${DateTime.formatIso(input.until)})
      ON CONFLICT (run) DO UPDATE SET text = excluded.text, until = excluded.until`;
  }, Effect.orDie);

  const raw = Effect.fn("Log.raw")(function* (input: RawRef) {
    const now = DateTime.formatIso(yield* DateTime.now);

    const [row] = yield* sql<RawRow>`
      SELECT run, text, until FROM log_raw
      WHERE run = ${input.run} AND until > ${now}`.pipe(Effect.orDie);

    if (row === undefined) return yield* new RawLogGone({ run: input.run });

    return decodeRawLog(row);
  });

  const prune = Effect.fn("Log.prune")(function* () {
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);

    const entryCutoff = DateTime.formatIso(
      DateTime.subtract(now, { days: rawDays }),
    );

    const rollupCutoff = localDay(DateTime.subtract(now, { days: rollupDays }));

    const reportCutoff = DateTime.formatIso(
      DateTime.subtract(now, { days: rollupDays }),
    );

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const unrolled = yield* sql<{ readonly day: string }>`
          SELECT DISTINCT day FROM log_entries
          WHERE notable = 0 AND at < ${entryCutoff}
            AND day NOT IN (SELECT day FROM log_rollups)`;

        for (const { day: unrolledDay } of unrolled) {
          yield* rollUp({ day: unrolledDay });
        }

        const droppedEntries = yield* sql`
          DELETE FROM log_entries
          WHERE notable = 0 AND at < ${entryCutoff}
            AND day IN (SELECT day FROM log_rollups)
          RETURNING id`;

        const droppedRollups = yield* sql`
          DELETE FROM log_rollups WHERE day < ${rollupCutoff} RETURNING day`;

        const droppedRaw = yield* sql`
          DELETE FROM log_raw WHERE until <= ${nowIso} RETURNING run`;

        // A report goes with its day's roll-up: the longest the Log keeps anything about a day
        yield* sql`DELETE FROM log_reports WHERE at < ${reportCutoff}`;

        return {
          entries: droppedEntries.length,
          rollups: droppedRollups.length,
          raw: droppedRaw.length,
        } satisfies Pruned;
      }),
    );
  }, Effect.orDie);

  const tail = (input: Read) =>
    Stream.fromPubSub(entries).pipe(Stream.filter(matches(input)));

  const search = Effect.fn("Log.search")(function* (input: SearchQuery) {
    const limit = clamp(input.limit, 1, 50);
    const match = literalMatch(input.text);

    if (match === "") return [];

    const rows = yield* sql<EntryRow>`
      SELECT e.* FROM log_search
      JOIN log_entries e ON e.id = log_search.entry
      WHERE log_search MATCH ${match}
        AND ${input.coordinator === undefined ? sql`1 = 1` : sql`e.coordinator = ${input.coordinator}`}
      ORDER BY e.id DESC LIMIT ${limit}`;

    return rows.map(toEntry);
  }, Effect.orDie);

  const report = Effect.fn("Log.report")(function* (input: ReportRef) {
    const [row] = yield* sql<ReportRow>`
      SELECT * FROM log_reports WHERE id = ${input.id}`.pipe(Effect.orDie);

    if (row === undefined) return yield* new ReportNotFound({ id: input.id });

    return toReport(row);
  });

  const reports = Effect.fn("Log.reports")(function* (input: Reports) {
    const owner =
      input.coordinator === undefined
        ? sql`1 = 1`
        : sql`coordinator = ${input.coordinator}`;

    const rows = yield* sql<Omit<ReportRow, "markdown">>`
      SELECT id, run, coordinator, automation, title, at FROM log_reports
      WHERE ${owner}
      ORDER BY at DESC, id DESC
      LIMIT ${clamp(input.limit ?? 50, 1, 200)} OFFSET ${Math.max(input.offset ?? 0, 0)}`.pipe(
      Effect.orDie,
    );

    const [count] = yield* sql<{ readonly total: number }>`
      SELECT COUNT(*) AS total FROM log_reports WHERE ${owner}`.pipe(
      Effect.orDie,
    );

    return { reports: rows.map(toListing), total: count?.total ?? 0 };
  });

  return Service.of({
    append,
    read,
    day,
    rollUp,
    keepRaw,
    raw,
    prune,
    report,
    reports,
    tail,
    search,
  });
});

/** The log without its nightly fiber, for callers that drive the roll-up and prune themselves. */
export const layerSqlWithoutHousekeeping = Layer.effect(Service, make);

const housekeeping = Layer.effectDiscard(
  Effect.gen(function* () {
    const log = yield* Service;
    const config = yield* ServerConfig;

    const untilNextRun = Effect.gen(function* () {
      const now = DateTime.setZone(yield* DateTime.now, config.zone);
      const midnight = DateTime.startOf(now, "day");
      const today = DateTime.add(midnight, { minutes: nightlyMinutes });

      const next =
        DateTime.toEpochMillis(today) > DateTime.toEpochMillis(now)
          ? today
          : DateTime.add(midnight, { days: 1, minutes: nightlyMinutes });

      return Duration.millis(
        DateTime.toEpochMillis(next) - DateTime.toEpochMillis(now),
      );
    });

    const nightly = Effect.gen(function* () {
      const now = DateTime.setZone(yield* DateTime.now, config.zone);

      yield* log.rollUp({
        day: DateTime.formatIsoDate(DateTime.subtract(now, { days: 1 })),
      });
      yield* log.prune();
    }).pipe(
      Effect.catchCause((cause) =>
        log
          .append({
            kind: "system",
            text: "The nightly log roll-up failed",
            notable: true,
            level: "error",
            data: { cause: String(cause) },
          })
          .pipe(Effect.ignore),
      ),
    );

    yield* Effect.forever(
      Effect.flatMap(untilNextRun, Effect.sleep).pipe(Effect.andThen(nightly)),
    ).pipe(Effect.forkScoped);
  }),
);

export const layerSql = housekeeping.pipe(
  Layer.provideMerge(layerSqlWithoutHousekeeping),
);
