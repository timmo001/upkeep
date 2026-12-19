/**
 * Which of an owner's repositories the `projects-candidates` step finds, a
 * pure module: public and not archived, and made or pushed since the cursor.
 * The newest `pushedAt` read is where the cursor moves to.
 */

export interface Repo {
  readonly name: string;
  readonly description: string | null;
  readonly topics: ReadonlyArray<string>;
  readonly homepage: string | null;
  readonly fork: boolean;
  readonly isTemplate: boolean;
  readonly createdAt: string;
  readonly pushedAt: string | null;
  readonly archived: boolean;
  readonly private: boolean;
}

const after = (date: string | null, cursor: number) =>
  date !== null && Date.parse(date) > cursor;

/** Whether a repository may be listed at all: public and not archived. */
export const listable = (repo: Repo) => !repo.private && !repo.archived;

/** Whether a repository counts as a candidate since the cursor (epoch milliseconds). */
export const candidate = (repo: Repo, cursor: number) =>
  listable(repo) &&
  (after(repo.createdAt, cursor) || after(repo.pushedAt, cursor));

/** The newest `pushedAt` among repositories, or `fallback` when none was pushed. */
export const newest = (repos: ReadonlyArray<Repo>, fallback: number) =>
  repos.reduce(
    (max, repo) =>
      repo.pushedAt === null ? max : Math.max(max, Date.parse(repo.pushedAt)),
    fallback,
  );
