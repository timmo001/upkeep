/**
 * The Log service's tables, written by S4: entries, a full-text index of the
 * notable ones, roll-ups and raw run logs. The store's baseline runs these in
 * its fixed order; no other service reads or writes them.
 */
export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS log_entries (
    id TEXT PRIMARY KEY,
    key TEXT UNIQUE,
    at TEXT NOT NULL,
    day TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    notable INTEGER NOT NULL,
    level TEXT NOT NULL,
    coordinator TEXT,
    work TEXT,
    run TEXT,
    automation TEXT,
    session TEXT,
    message TEXT,
    check_id TEXT,
    wiki TEXT,
    data TEXT
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS log_entries_coordinator ON log_entries (coordinator, id)`,
  `CREATE INDEX IF NOT EXISTS log_entries_work ON log_entries (work, id)`,
  `CREATE INDEX IF NOT EXISTS log_entries_run ON log_entries (run, id)`,
  `CREATE INDEX IF NOT EXISTS log_entries_day ON log_entries (day, notable)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS log_search USING fts5(text, entry UNINDEXED)`,
  `CREATE TABLE IF NOT EXISTS log_rollups (
    day TEXT NOT NULL,
    coordinator TEXT NOT NULL,
    counts TEXT NOT NULL,
    text TEXT NOT NULL,
    PRIMARY KEY (day, coordinator)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS log_raw (
    run TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    until TEXT NOT NULL
  ) STRICT`,
  // release-17: 3f. A report a run made, kept for the dashboard and the Inbox
  `CREATE TABLE IF NOT EXISTS log_reports (
    id TEXT PRIMARY KEY,
    run TEXT,
    coordinator TEXT,
    automation TEXT,
    title TEXT NOT NULL,
    markdown TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS log_reports_coordinator ON log_reports (coordinator, at)`,
];
