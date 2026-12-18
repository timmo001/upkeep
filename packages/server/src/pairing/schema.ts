/**
 * Pairing's tables, written by S1. The store's baseline runs these in its
 * fixed order; only Infra reads or writes them.
 */
export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS pairings (
    code TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    machine TEXT,
    expires_at TEXT NOT NULL
  ) STRICT`,
];
