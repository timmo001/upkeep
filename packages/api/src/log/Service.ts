/**
 * The Log service: the one log. Every service appends to it; the dashboard,
 * the Daily summary and agents (only when asked, recent first) read it.
 * Roll-ups and retention run here. The server implements it in
 * `server/src/log/`.
 */
import { Context, type Effect, type Stream } from "effect";
import type { SearchQuery } from "../search.ts";
import type {
  Day,
  DayFeed,
  Entry,
  NewEntry,
  Page,
  Pruned,
  RawLog,
  RawLogGone,
  RawRef,
  Read,
  Report,
  ReportList,
  ReportNotFound,
  ReportRef,
  Reports,
  Rollup,
} from "./Schema.ts";

export interface Interface {
  readonly append: (input: NewEntry) => Effect.Effect<Entry>;
  readonly read: (input: Read) => Effect.Effect<Page>;
  readonly day: (input: Day) => Effect.Effect<DayFeed>;
  /** Rolls up a finished day; running it twice changes nothing. */
  readonly rollUp: (input: Day) => Effect.Effect<ReadonlyArray<Rollup>>;
  readonly keepRaw: (input: RawLog) => Effect.Effect<void>;
  readonly raw: (input: RawRef) => Effect.Effect<RawLog, RawLogGone>;
  /** Drops what retention lets go, as of the clock's now. */
  readonly prune: () => Effect.Effect<Pruned>;
  /** One kept report, for the dashboard to open. */
  readonly report: (input: ReportRef) => Effect.Effect<Report, ReportNotFound>;
  /** The kept reports, newest first, as titles and times, with how many there are in all. */
  readonly reports: (input: Reports) => Effect.Effect<ReportList>;
  /** New entries as they're appended, for the dashboard's Log. */
  readonly tail: (input: Read) => Stream.Stream<Entry>;
  /** Entries whose text matches, newest first. */
  readonly search: (input: SearchQuery) => Effect.Effect<ReadonlyArray<Entry>>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/log/Service",
) {}
