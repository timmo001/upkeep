/**
 * The GitHub service's tables, written by S12: kept events (never whole
 * bodies), the Attention cache per coordinator and Shepherd's records, and the
 * Pull requests sheet's items, what's hidden from it and its settings. The
 * store's baseline runs these in its fixed order; no other service reads or
 * writes them.
 */
export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS github_events (
    delivery TEXT PRIMARY KEY,
    event TEXT NOT NULL,
    action TEXT,
    repo TEXT NOT NULL,
    sha TEXT,
    ref TEXT,
    default_branch INTEGER,
    number INTEGER,
    conclusion TEXT,
    workflow TEXT,
    url TEXT,
    package TEXT,
    version TEXT,
    actor TEXT NOT NULL,
    bot INTEGER NOT NULL,
    made_by TEXT,
    received_at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS github_events_by_repo ON github_events (repo, event, workflow, received_at)`,
  `CREATE TABLE IF NOT EXISTS attention_items (
    coordinator TEXT NOT NULL,
    url TEXT NOT NULL,
    repo TEXT NOT NULL,
    kind TEXT NOT NULL,
    number INTEGER,
    title TEXT NOT NULL,
    state TEXT NOT NULL,
    asks_you INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (coordinator, url)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS attention_refreshed (
    coordinator TEXT PRIMARY KEY,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS shepherd_prs (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    setting TEXT,
    hours TEXT,
    state TEXT NOT NULL,
    stopped TEXT,
    seen TEXT,
    added_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (repo, number)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS shepherd_events (
    key TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    url TEXT,
    author TEXT,
    trusted INTEGER,
    run TEXT,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS shepherd_events_by_pr ON shepherd_events (repo, number, at)`,
  `CREATE TABLE IF NOT EXISTS pull_request_items (
    url TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    first_seen INTEGER NOT NULL,
    changed_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS pull_request_hidden (
    url TEXT PRIMARY KEY,
    mode TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    at INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS pull_request_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT`,
];
