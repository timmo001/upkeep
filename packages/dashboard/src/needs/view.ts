/**
 * What the right column works out before it draws, as pure functions so they
 * can be property-tested: which needs are for the selected coordinator and
 * which are elsewhere, the catch-up in words, the commits shown before the
 * fold is opened and what each calls its repository, and the status rows and
 * notes with their dots.
 */
import type { Tile, TileState } from "@upkeep/api/coordinators/Schema";
import { liveOf } from "@upkeep/api/coordinators/tiles";
import type { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import type { CatchUp, Commit } from "@upkeep/api/sidebar";
import { isQuiet } from "@upkeep/api/sidebar";
import type { DateTime } from "effect";

export type Scope = "here" | "all";

export const scopes: ReadonlyArray<Scope> = ["here", "all"];

/** One thing waiting on the user, held or a handover, for the Needs-you line. */
export interface Need {
  readonly coordinator: CoordinatorId;
  readonly title: string;
}

export interface Line {
  /** How many are for the scope. */
  readonly count: number;
  /** How many are for another coordinator, with `here`; 0 with `all`. */
  readonly elsewhere: number;
  /** The first in the order given among those for the scope. */
  readonly first: string | undefined;
}

export const lineOf = (
  needs: ReadonlyArray<Need>,
  scope: Scope,
  coordinator: CoordinatorId,
): Line => {
  const mine =
    scope === "all"
      ? needs
      : needs.filter((need) => need.coordinator === coordinator);

  return {
    count: mine.length,
    elsewhere: needs.length - mine.length,
    first: mine[0]?.title,
  };
};

/** How many live and recent commits show with the not-live ones, before the fold is opened to scroll. */
export const recentLive = 5;

/** The not-live commits first, then the newest of the rest, in the order given. */
export const commitsShown = (commits: ReadonlyArray<Commit>) => [
  ...commits.filter((commit) => commit.standing === "not-live"),
  ...commits
    .filter((commit) => commit.standing !== "not-live")
    .slice(0, recentLive),
];

/** A tile's link as an address to open: only a web address, so a stored `javascript:` link is never bound to an anchor. */
export const webLink = (link: string | undefined) => {
  if (link === undefined) return undefined;

  try {
    const url = new URL(link);

    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
};

export const shortSha = (commit: Pick<Commit, "sha">) => commit.sha.slice(0, 7);

const nameOf = (repo: RepoSlug) => repo.slice(repo.indexOf("/") + 1);

/**
 * What a commit's row calls its repository, `repos` being every one the list
 * is of: nothing when there's only one, else its name without the owner, or
 * the whole `owner/name` when another of them has the same name.
 */
export const repoLabel = (repo: RepoSlug, repos: ReadonlyArray<RepoSlug>) => {
  if (repos.length < 2) return undefined;

  const name = nameOf(repo).toLowerCase();

  return repos.some(
    (other) => other !== repo && nameOf(other).toLowerCase() === name,
  )
    ? repo
    : nameOf(repo);
};

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

const dayMs = 24 * 60 * 60 * 1000;

/** A time today, a weekday and time within the week, else the date. */
export const whenText = (when: number, now: number) => {
  const at = new Date(when);

  const time = at.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });

  if (now - when < dayMs && at.getDate() === new Date(now).getDate())
    return time;

  return now - when < 6 * dayMs
    ? `${at.toLocaleDateString([], { weekday: "short" })} ${time}`
    : at.toLocaleDateString([], { day: "numeric", month: "short" });
};

/** When a catch-up counts from; "the last day" before they have first pressed Caught up. */
export const sinceText = (catchUp: CatchUp, now: number) =>
  catchUp.seen ? whenText(catchUp.since, now) : "the last day";

/** The catch-up as one sentence from what it counts; nothing new says so. */
export const catchUpText = (catchUp: CatchUp, now: number) => {
  const since = sinceText(catchUp, now);

  if (isQuiet(catchUp)) return `Nothing new since ${since}.`;

  const commits =
    catchUp.commits === 0
      ? []
      : [
          catchUp.live + catchUp.notLive === 0
            ? plural(catchUp.commits, "commit")
            : catchUp.notLive === 0
              ? `${plural(catchUp.commits, "commit")}, ${catchUp.live} live`
              : `${plural(catchUp.commits, "commit")}, ${catchUp.live} live, ${catchUp.notLive} not yet`,
        ];

  const work = [
    ...(catchUp.finished === 0
      ? []
      : [`${plural(catchUp.finished, "piece")} of work done`]),
    ...(catchUp.moved === 0 ? [] : [`${catchUp.moved} moved on`]),
  ];

  const answered =
    catchUp.answered === 0
      ? []
      : [`${plural(catchUp.answered, "decision")} answered`];

  return `Since ${since}: ${[...commits, ...work, ...answered].join(", ")}.`;
};

/** The rows the server fills, and the coordinator's own notes that still last; what it marks running is in the server's Running row. */
export const columnOf = (tiles: ReadonlyArray<Tile>, now: DateTime.Utc) => ({
  status: tiles.filter((tile) => tile.by === "server"),
  notes: liveOf(
    tiles.filter(
      (tile) => tile.by === "coordinator" && tile.kind !== "running",
    ),
    now,
  ),
});

/** A row's dot. */
export const tileTones: Readonly<
  Record<TileState, "success" | "warning" | "neutral">
> = {
  ok: "success",
  warn: "warning",
  off: "neutral",
};
