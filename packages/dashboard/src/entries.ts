/**
 * How inbox entries read: repository titles, what an entry did as a heading
 * and a line, its kind and the day it belongs to. Shared by the inbox and the
 * repository pages.
 */
import { Domain } from "@upkeep/api";

/** Repository titles by `owner/name`, lower-cased. */
export type Titles = ReadonlyMap<string, string>;

/**
 * What each tracked repository shows by, by lower-cased `owner/name`: its
 * name, set by hand or by a worker, or else its README title.
 */
export const titlesOf = (repos: ReadonlyArray<Domain.TrackedRepo>): Titles =>
  new Map(
    repos.flatMap((repo) => {
      const shown = repo.name ?? repo.title;

      return shown === null ? [] : [[repo.repo.toLowerCase(), shown]];
    }),
  );

/** A repository's title, or its name when it has none. */
export const titleOf = (repo: string, titles: Titles) =>
  titles.get(repo.toLowerCase()) ?? repo.split("/").at(-1) ?? repo;

/** The distinct repositories an entry reached, by title. */
export const reposOf = (entry: Domain.Entry, titles: Titles) => [
  ...new Set(entry.items.map((item) => titleOf(item.repo, titles))),
];

/** The job that finds each kind of entry when no run of its own is kept. */
const findingJobs: Record<Domain.EntryKind, string | null> = {
  needs: null,
  release: "releases",
  commit: "watch",
  update: "watch",
  drift: "drift",
  fix: "heal",
};

/**
 * The job behind an entry, by ID: the job it holds up, its run's job, or the
 * job that finds its kind.
 */
export const jobOf = (entry: Domain.Entry) =>
  entry.job ?? entry.runJob ?? findingJobs[entry.kind];

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/** A list in words: "a, b and c". */
export const listed = (words: ReadonlyArray<string>) =>
  words.length <= 1
    ? (words[0] ?? "")
    : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

/** Commits that say little on their own, left out of a heading. */
const filler =
  /^(Release |Merge |Bump version|Update (dependency |lockfile|\S+ (digest|action))|Format|Lint|wip$)/i;

export const fixesOf = (entry: Domain.Entry) =>
  entry.items.filter(Domain.isFix);

/**
 * What an entry did, as a heading and a line under it. Commits lead with
 * their newest change worth reading and list the next few; a release says
 * where it went; an update or drift move, which repositories it reached.
 */
export const describe = (entry: Domain.Entry, titles: Titles) => {
  const repos = reposOf(entry, titles);

  switch (entry.kind) {
    case "commit": {
      const newest = entry.items.toReversed();
      const worth = newest.filter((item) => !filler.test(item.text));
      const shown = worth.length > 0 ? worth : newest;
      const [lead, ...rest] = shown.map((item) => item.text);
      const more = entry.items.length - 1 - Math.min(rest.length, 3);

      return {
        heading: `${repos[0] ?? "?"}: ${lead ?? entry.title}`,
        description: [
          ...rest.slice(0, 3),
          ...(more > 0 ? [plural(more, "more commit")] : []),
        ].join(" · "),
      };
    }

    case "release": {
      const fixed = fixesOf(entry);

      return {
        heading:
          repos.length === 0
            ? `${entry.title} released`
            : `${entry.title} reached ${plural(repos.length, "repository", "repositories")}`,
        description: [
          listed(repos),
          ...(fixed.length > 0
            ? [`${plural(fixed.length, "fix", "fixes")} by Upkeep`]
            : []),
        ]
          .filter((part) => part !== "")
          .join(" · "),
      };
    }

    default:
      return {
        heading: entry.title,
        description:
          repos.length > 4
            ? plural(repos.length, "repository", "repositories")
            : listed(repos),
      };
  }
};

export const kinds: Record<
  Domain.EntryKind,
  { readonly label: string; readonly tone: string }
> = {
  needs: { label: "Needs you", tone: "warning" },
  release: { label: "Release", tone: "accent" },
  update: { label: "Update", tone: "info" },
  drift: { label: "Drift", tone: "info" },
  fix: { label: "Fixed by Upkeep", tone: "success" },
  commit: { label: "Commits", tone: "neutral" },
};

/** The day an entry belongs to, as the feed's heading. */
export const dayOf = (millis: number) => {
  const day = new Date(millis).toDateString();
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86_400_000);

  if (day === today.toDateString()) return "Today";

  if (day === yesterday.toDateString()) return "Yesterday";

  return new Date(millis).toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
};
