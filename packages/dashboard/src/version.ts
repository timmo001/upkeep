/**
 * Where the server's build sits among Upkeep's latest commits, for the
 * version drawer: the commit a version was built from, and each commit as
 * the one running, live already, or not live yet.
 */
import type { Domain } from "@upkeep/api";

/** Upkeep's own repository, whose commits the drawer lists. */
export const upkeepRepo = "timmo001/upkeep";

/**
 * The commit a build's version names, such as `31886aa` in
 * `0.0.0.r741.g31886aa-1`, or null for one that names none, such as `dev` or
 * a release.
 */
export const commitOf = (version: string): string | null =>
  /\.g([0-9a-f]{7,40})(?:-|$)/.exec(version)?.[1] ?? null;

/** How a commit stands against the running build. */
export type CommitPlace = "running" | "live" | "pending";

export interface PlacedCommit {
  readonly sha: string;
  readonly title: string;
  readonly url: string;
  readonly at: number;
  readonly place: CommitPlace;
}

/** The full SHA an Activity commit's ID ends with, after its `@`. */
const shaOf = (item: Domain.TimelineItem) =>
  item.id.slice(item.id.lastIndexOf("@") + 1);

/**
 * The commits newest first, each placed against `running`: those above the
 * running one aren't live yet. When the running commit isn't among them,
 * nothing can be placed, so every commit is `live` and `found` is false.
 */
export const placeCommits = (
  items: ReadonlyArray<Domain.TimelineItem>,
  running: string | null,
) => {
  const sorted = items
    .flatMap((item) =>
      item.kind === "commit"
        ? [{ sha: shaOf(item), title: item.title, url: item.url, at: item.at }]
        : [],
    )
    .sort((a, b) => b.at - a.at);

  const index =
    running === null
      ? -1
      : sorted.findIndex((commit) => commit.sha.startsWith(running));

  const placeOf = (at: number): CommitPlace => {
    if (index < 0 || at > index) return "live";

    return at === index ? "running" : "pending";
  };

  return {
    found: index >= 0,
    commits: sorted.map((commit, at): PlacedCommit => ({
      ...commit,
      place: placeOf(at),
    })),
  };
};
