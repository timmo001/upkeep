/**
 * Backups' tables, written by S1: the record of each backup. The store's
 * baseline runs these in its fixed order; only Infra reads or writes them.
 */
export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS backups (
    id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    generation TEXT NOT NULL,
    integrity TEXT NOT NULL,
    file TEXT NOT NULL
  ) STRICT`,
];
