/** The Daily summary's table, one row per pushed head; `sql` is read only by `Sql.ts`. */
export const statements = [
  `CREATE TABLE IF NOT EXISTS summary_pushes (
    repo TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    branch TEXT NOT NULL,
    first_sha TEXT,
    run TEXT,
    line TEXT,
    visible INTEGER,
    whose TEXT,
    updated INTEGER,
    at TEXT NOT NULL,
    PRIMARY KEY (repo, commit_sha)
  ) STRICT`,
];
