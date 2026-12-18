/**
 * The Checks service's tables, written by S13. The store's baseline runs
 * these in its fixed order; no other service reads or writes them.
 */
export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS checks (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    repo TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    speed TEXT NOT NULL,
    inputs TEXT NOT NULL,
    ran TEXT NOT NULL,
    ran_session TEXT,
    state TEXT NOT NULL,
    summary TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS checks_by_commit ON checks (repo, commit_sha, name)`,
];
