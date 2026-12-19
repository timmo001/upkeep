/**
 * Access tokens' tables, written by S1. The store's baseline runs these in
 * its fixed order; only Infra reads or writes them. Only a token secret's
 * SHA-256 is stored.
 */
export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    scope TEXT NOT NULL,
    machine TEXT,
    secret_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_used TEXT
  ) STRICT`,
];
