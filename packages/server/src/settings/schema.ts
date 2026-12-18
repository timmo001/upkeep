/**
 * Settings' tables, written by S1: settings and the model profiles map. The
 * store's baseline runs these in its fixed order; only Infra reads or
 * writes them.
 */
export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT`,
];
