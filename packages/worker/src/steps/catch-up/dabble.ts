/**
 * When the `catch-up` step notices he's been working somewhere he doesn't
 * follow, a pure module: his own pull requests, reviews and comments over 14
 * days, counted per repository in no followed area. Two or more there, or a
 * first pull request in a repository new to him, is a dabble, at most one per
 * run, and the same repository not again for 90 days.
 */

export interface Activity {
  readonly repo: string;
  readonly kind: "pull" | "review" | "comment";
}

export interface Dabble {
  readonly repo: string;
  readonly count: number;
  readonly why: "repeated" | "first";
}

export const windowDays = 14;

export const quietDays = 90;

/** The busiest repository he's been working in without following it, or none. */
export const dabbling = (input: {
  readonly activity: ReadonlyArray<Activity>;
  /** Repositories in the areas he follows. */
  readonly followed: ReadonlyArray<string>;
  /** Repositories his pull requests were already seen in. */
  readonly known: ReadonlySet<string>;
  /** Repositories asked about lately, and so left alone. */
  readonly recent: ReadonlySet<string>;
}): Dabble | undefined => {
  const listed = new Set(input.followed.map((repo) => repo.toLowerCase()));

  const counts = new Map<
    string,
    { name: string; count: number; pulls: number }
  >();

  for (const { repo, kind } of input.activity) {
    const key = repo.toLowerCase();

    if (listed.has(key) || input.recent.has(key)) continue;

    const had = counts.get(key) ?? { name: repo, count: 0, pulls: 0 };

    counts.set(key, {
      name: had.name,
      count: had.count + 1,
      pulls: had.pulls + (kind === "pull" ? 1 : 0),
    });
  }

  const found = [...counts]
    .flatMap(([key, { name, count, pulls }]): ReadonlyArray<Dabble> =>
      count >= 2
        ? [{ repo: name, count, why: "repeated" }]
        : pulls > 0 && !input.known.has(key)
          ? [{ repo: name, count, why: "first" }]
          : [],
    )
    .toSorted((a, b) => b.count - a.count || a.repo.localeCompare(b.repo));

  return found[0];
};

/**
 * The repositories his pull requests were already seen in, and which of them
 * to save now. Once seeded they're only those saved; the first time they're
 * the repositories of his pull requests in the window, saved so the next run
 * doesn't take them for new, nor seed again over a repository that is.
 */
export const knownRepos = (input: {
  readonly saved: ReadonlyArray<string>;
  readonly seeded: boolean;
  readonly activity: ReadonlyArray<Activity>;
}) => {
  const none: ReadonlyArray<string> = [];

  if (input.seeded || input.saved.length > 0)
    return { known: new Set(input.saved), seed: none };

  const pulls = [
    ...new Set(
      input.activity.flatMap((each) =>
        each.kind === "pull" ? [each.repo.toLowerCase()] : [],
      ),
    ),
  ];

  return { known: new Set(pulls), seed: pulls };
};
