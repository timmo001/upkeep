/**
 * The Machines service's tables, written by S8. The store's baseline runs
 * these in its fixed order; no other service reads or writes them. Whether a
 * machine is connected is live state in memory, never stored.
 */
export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS machines (
    id TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    protocol INTEGER NOT NULL,
    capabilities TEXT NOT NULL,
    placement TEXT NOT NULL,
    last_seen TEXT NOT NULL
  ) STRICT`,
];
