/**
 * The Wiki service's tables, written by S10: the index, proposals, notices
 * and who relies on what. The store's baseline runs these in its fixed
 * order; no other service reads or writes them.
 *
 * `wiki_pages` is the index over the checkout's files, rebuilt by `reindex`;
 * only `verified_at` is kept across it. `wiki_search` is an FTS5 table, which
 * can't be STRICT, kept in step with `wiki_pages` by the service in the same
 * transaction as each write. `by` in `wiki_proposals` holds the proposer's
 * `{ coordinator, session?, handover? }` as JSON.
 */
export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS wiki_pages (
    path TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    coordinators TEXT NOT NULL,
    markdown TEXT NOT NULL,
    decisions TEXT NOT NULL,
    verified_at TEXT,
    updated_at TEXT NOT NULL
  ) STRICT`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS wiki_search USING fts5 (
    path,
    title,
    summary,
    markdown
  )`,
  `CREATE TABLE IF NOT EXISTS wiki_proposals (
    id TEXT PRIMARY KEY,
    key TEXT UNIQUE,
    path TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    heading TEXT,
    why TEXT NOT NULL,
    by TEXT NOT NULL,
    state TEXT NOT NULL,
    held TEXT,
    urgent INTEGER NOT NULL,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS wiki_proposals_state ON wiki_proposals (state, at)`,
  `CREATE INDEX IF NOT EXISTS wiki_proposals_held ON wiki_proposals (held)`,
  `CREATE TABLE IF NOT EXISTS wiki_notices (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    heading TEXT,
    summary TEXT NOT NULL,
    coordinators TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS wiki_notices_at ON wiki_notices (at DESC)`,
  `CREATE TABLE IF NOT EXISTS wiki_relies (
    coordinator TEXT NOT NULL,
    path TEXT NOT NULL,
    PRIMARY KEY (coordinator, path)
  ) STRICT`,
];
