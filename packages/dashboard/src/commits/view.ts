/**
 * What the Commits sheet works out before it draws, as pure functions so they
 * can be property-tested: a commit as a table row, the time and status
 * columns' words, and the next page joined to the rows already drawn.
 */
import type { RepoSlug } from "@upkeep/api/ids";
import type { Commit } from "@upkeep/api/sidebar";
import { since } from "../live/support.ts";

/** A commit as a `gw-table` row: plain values only, keyed by repository and sha. */
export interface CommitRow {
  readonly [column: string]: string | number | boolean | null | undefined;
  readonly key: string;
  readonly repo: string;
  readonly sha: string;
  readonly url: string;
  readonly subject: string;
  readonly author: string;
  readonly at: number;
  readonly standing: Commit["standing"];
  /** The connected machines still behind it, as one string; empty when none are. */
  readonly behind: string;
}

export const rowOf = (commit: Commit): CommitRow => ({
  key: `${commit.repo}@${commit.sha}`,
  repo: commit.repo,
  sha: commit.sha.slice(0, 7),
  url: commit.url,
  subject: commit.subject,
  author: commit.author,
  at: commit.at,
  standing: commit.standing,
  behind: (commit.behind ?? []).join(", "),
});

/**
 * Whether the table has a Repository column: only with more than one to show,
 * the list being of several (`repos`) and the filter (`chosen`) not narrowing
 * it to one.
 */
export const showsRepository = (
  repos: ReadonlyArray<RepoSlug>,
  chosen: RepoSlug | undefined,
) => chosen === undefined && repos.length > 1;

/** The rows with the next page after them; a commit already drawn keeps its place. */
export const appended = (
  rows: ReadonlyArray<CommitRow>,
  page: ReadonlyArray<CommitRow>,
): ReadonlyArray<CommitRow> => {
  const known = new Set(rows.map((row) => row.key));

  return [...rows, ...page.filter((row) => !known.has(row.key))];
};

const monthMs = 30 * 24 * 60 * 60 * 1000;

/** How long ago a commit was ("4m ago", "3d ago"), or its date once it is over a month old. */
export const timeText = (at: number, now: number) => {
  if (at === 0) return "";

  if (now - at > monthMs)
    return new Date(at).toLocaleDateString([], {
      day: "numeric",
      month: "short",
      year: "numeric",
    });

  const ago = since(at, now);

  return ago === "now" ? "now" : `${ago} ago`;
};

export const standingLabel: Readonly<Record<Commit["standing"], string>> = {
  live: "Live",
  pushed: "Pushed",
  "not-live": "Not live",
};

export const standingTone: Readonly<
  Record<Commit["standing"], "success" | "neutral" | "warning">
> = {
  live: "success",
  pushed: "neutral",
  "not-live": "warning",
};
