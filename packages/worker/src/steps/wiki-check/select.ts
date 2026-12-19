/**
 * What `wiki-check` looks at, pure modules' work: the entries worth checking
 * (a repository, source, machine or note page never verified or last verified
 * longer ago than `staleDays`, the oldest verification first, at most
 * `perRun`), and the work in progress that has had no log entry for too long.
 */
import type { PageKind } from "@upkeep/api/wiki/Schema";
import { DateTime } from "effect";

const day = 24 * 60 * 60 * 1000;

/** The kinds of page the check verifies against the real world. */
export const checkedKinds: ReadonlyArray<PageKind> = [
  "repo",
  "source",
  "machine",
  "note",
];

/** The parts of an index entry the choice reads. */
export interface Candidate {
  readonly path: string;
  readonly kind: PageKind;
  readonly coordinators: ReadonlyArray<string>;
  readonly verifiedAt?: DateTime.Utc;
}

export interface Selection {
  readonly now: number;
  readonly staleDays: number;
  readonly perRun: number;
  /** Only pages in this coordinator's remit; every page when absent. */
  readonly coordinator?: string | undefined;
}

/** When the entry was verified, or `-Infinity` when never: the sort key. */
const verifiedMillis = (entry: Candidate) =>
  entry.verifiedAt === undefined
    ? Number.NEGATIVE_INFINITY
    : DateTime.toEpochMillis(entry.verifiedAt);

export const selectEntries = <E extends Candidate>(
  entries: ReadonlyArray<E>,
  selection: Selection,
): ReadonlyArray<E> =>
  entries
    .filter(
      (entry) =>
        checkedKinds.includes(entry.kind) &&
        (selection.coordinator === undefined ||
          entry.coordinators.includes(selection.coordinator)) &&
        selection.now - verifiedMillis(entry) > selection.staleDays * day,
    )
    .toSorted(
      (a, b) =>
        (verifiedMillis(a) === verifiedMillis(b)
          ? 0
          : verifiedMillis(a) < verifiedMillis(b)
            ? -1
            : 1) || a.path.localeCompare(b.path),
    )
    .slice(0, Math.max(0, selection.perRun));

/**
 * Whether work has had nothing for `days` days: its newest log entry, or the
 * day it began when it has none, is that far back.
 */
export const isStale = (input: {
  readonly now: number;
  readonly days: number;
  readonly lastEntryAt: number | undefined;
  readonly createdAt: number;
}) => input.now - (input.lastEntryAt ?? input.createdAt) > input.days * day;
