/**
 * The log's shapes: one log for every coordinator, filtered per coordinator.
 * Notable rows are kept for good, daily roll-ups for a year, and raw run
 * logs only for failed or needs-you runs, for 7 days. Needs-you is current
 * state in Held, never a log row. The log never goes in briefs.
 */
import { Schema } from "effect";
import {
  AutomationId,
  CheckId,
  CoordinatorId,
  Instant,
  Json,
  LogEntryId,
  MessageId,
  RunId,
  SessionId,
  WikiPath,
  WorkId,
} from "../ids.ts";

export const EntryKind = Schema.Literals([
  "run",
  "talk",
  "wiki",
  "check",
  "work",
  "session",
  "system",
]);

export type EntryKind = typeof EntryKind.Type;

export const Entry = Schema.Struct({
  id: LogEntryId,
  at: Instant,
  kind: EntryKind,
  /** Plain words, by the wording rules: what happened, not how. */
  text: Schema.NonEmptyString,
  notable: Schema.Boolean,
  level: Schema.Literals(["info", "warn", "error"]),
  coordinator: Schema.optionalKey(CoordinatorId),
  work: Schema.optionalKey(WorkId),
  run: Schema.optionalKey(RunId),
  automation: Schema.optionalKey(AutomationId),
  session: Schema.optionalKey(SessionId),
  message: Schema.optionalKey(MessageId),
  check: Schema.optionalKey(CheckId),
  wiki: Schema.optionalKey(WikiPath),
  data: Schema.optionalKey(Json),
});

export interface Entry extends Schema.Schema.Type<typeof Entry> {}

/**
 * A row to append. `key` makes the append idempotent: repeating a key returns
 * the row already written for it. `at` is only for imported rows, which keep
 * their original time; everything else is stamped now.
 */
export const NewEntry = Entry.mapFields(({ id: _id, at: _at, ...fields }) => ({
  ...fields,
  key: Schema.optionalKey(Schema.NonEmptyString),
  at: Schema.optionalKey(Instant),
}));

export interface NewEntry extends Schema.Schema.Type<typeof NewEntry> {}

export const Rollup = Schema.Struct({
  day: Schema.NonEmptyString,
  coordinator: Schema.optionalKey(CoordinatorId),
  counts: Schema.Record(Schema.String, Schema.Int),
  text: Schema.String,
});

export interface Rollup extends Schema.Schema.Type<typeof Rollup> {}

export const Read = Schema.Struct({
  coordinator: Schema.optionalKey(CoordinatorId),
  work: Schema.optionalKey(WorkId),
  run: Schema.optionalKey(RunId),
  kinds: Schema.optionalKey(Schema.Array(EntryKind)),
  notableOnly: Schema.optionalKey(Schema.Boolean),
  /** Recent first: entries before this one. */
  before: Schema.optionalKey(LogEntryId),
  limit: Schema.Int,
});

export interface Read extends Schema.Schema.Type<typeof Read> {}

export const Page = Schema.Struct({
  entries: Schema.Array(Entry),
  next: Schema.optionalKey(LogEntryId),
});

export interface Page extends Schema.Schema.Type<typeof Page> {}

/** A day's feed: its roll-ups and notable rows, for the Daily summary. */
export const Day = Schema.Struct({
  day: Schema.NonEmptyString,
  coordinator: Schema.optionalKey(CoordinatorId),
});

export interface Day extends Schema.Schema.Type<typeof Day> {}

export const DayFeed = Schema.Struct({
  day: Schema.NonEmptyString,
  rollups: Schema.Array(Rollup),
  notable: Schema.Array(Entry),
});

export interface DayFeed extends Schema.Schema.Type<typeof DayFeed> {}

export const RawLog = Schema.Struct({
  run: RunId,
  text: Schema.String,
  until: Instant,
});

export interface RawLog extends Schema.Schema.Type<typeof RawLog> {}

/**
 * A report kept for the dashboard to open and the Inbox to link, written when
 * a run that made an `Output.Report` ends (release-17: 3f). `id` is the
 * output's own, so a later run's report of the same id replaces it.
 */
export const Report = Schema.Struct({
  id: Schema.NonEmptyString,
  run: Schema.optionalKey(RunId),
  coordinator: Schema.optionalKey(CoordinatorId),
  automation: Schema.optionalKey(AutomationId),
  title: Schema.String,
  markdown: Schema.String,
  at: Instant,
});

export interface Report extends Schema.Schema.Type<typeof Report> {}

export const ReportRef = Schema.Struct({ id: Schema.NonEmptyString });

export interface ReportRef extends Schema.Schema.Type<typeof ReportRef> {}

/** A report as the list shows it: the title and when, without its markdown, which loads when one opens. */
export const ReportListing = Schema.Struct({
  id: Schema.NonEmptyString,
  run: Schema.optionalKey(RunId),
  coordinator: Schema.optionalKey(CoordinatorId),
  automation: Schema.optionalKey(AutomationId),
  title: Schema.String,
  at: Instant,
});

export interface ReportListing extends Schema.Schema.Type<
  typeof ReportListing
> {}

/** The reports newest first, one coordinator's or all of them, from `offset`. */
export const Reports = Schema.Struct({
  coordinator: Schema.optionalKey(CoordinatorId),
  limit: Schema.optionalKey(Schema.Int),
  offset: Schema.optionalKey(Schema.Int),
});

export interface Reports extends Schema.Schema.Type<typeof Reports> {}

/** One page of the list, and how many reports there are in all. */
export const ReportList = Schema.Struct({
  reports: Schema.Array(ReportListing),
  total: Schema.Int,
});

export interface ReportList extends Schema.Schema.Type<typeof ReportList> {}

export class ReportNotFound extends Schema.TaggedError<ReportNotFound>()(
  "ReportNotFound",
  { id: Schema.NonEmptyString },
) {}

export const RawRef = Schema.Struct({ run: RunId });

export interface RawRef extends Schema.Schema.Type<typeof RawRef> {}

export const Pruned = Schema.Struct({
  entries: Schema.Int,
  rollups: Schema.Int,
  raw: Schema.Int,
});

export interface Pruned extends Schema.Schema.Type<typeof Pruned> {}

export class RawLogGone extends Schema.TaggedError<RawLogGone>()("RawLogGone", {
  run: RunId,
}) {}
