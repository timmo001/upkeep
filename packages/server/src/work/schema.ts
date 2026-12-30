/**
 * The Work service's tables, written by S3. The store's baseline runs these
 * in its fixed order; no other service reads or writes them.
 *
 * `work_search` is an FTS5 table, which can't be STRICT. `work` is its id
 * column, kept in step by the service in the same transaction as each write.
 */
export const columns = [
  { table: "work", name: "done_at", type: "TEXT" },
  { table: "work", name: "status", type: "TEXT" },
  { table: "work", name: "place", type: "INTEGER" },
  { table: "work", name: "placed_by", type: "TEXT" },
];

export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS goals (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL REFERENCES projects (id),
    title TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS goals_project ON goals (project)`,
  `CREATE TABLE IF NOT EXISTS work (
    id TEXT PRIMARY KEY,
    goal TEXT REFERENCES goals (id),
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    stages TEXT NOT NULL,
    stage TEXT,
    state TEXT NOT NULL,
    stale INTEGER NOT NULL,
    coordinator TEXT NOT NULL,
    thread TEXT,
    repos TEXT NOT NULL,
    flow TEXT NOT NULL,
    links TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS work_updated ON work (updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS work_coordinator ON work (coordinator)`,
  `CREATE INDEX IF NOT EXISTS work_goal ON work (goal)`,
  `CREATE TABLE IF NOT EXISTS work_repos (
    work TEXT NOT NULL REFERENCES work (id),
    repo TEXT NOT NULL,
    PRIMARY KEY (work, repo)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS work_repos_repo ON work_repos (repo)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS work_search USING fts5 (
    title,
    body,
    work UNINDEXED
  )`,
  `CREATE TABLE IF NOT EXISTS branch_claims (
    repo TEXT NOT NULL,
    branch TEXT NOT NULL,
    work TEXT REFERENCES work (id),
    run TEXT,
    session TEXT,
    since TEXT NOT NULL,
    PRIMARY KEY (repo, branch),
    CHECK ((work IS NOT NULL) + (run IS NOT NULL) = 1)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS branch_claims_work ON branch_claims (work)`,
];
