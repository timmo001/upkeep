/**
 * The Machines service's tables, written by S8. The store's baseline runs
 * these in its fixed order; no other service reads or writes them. Whether a
 * machine is connected is live state in memory, never stored.
 */
import type { Column } from "../store/baseline.ts";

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

/** The worker process that last said hello, and when its first hello came; stores from before have neither. A machine's name is set from the dashboard or CLI, and stores from before have none. `restart` is the JSON of a pending restart while the worker drains. */
export const columns: ReadonlyArray<Column> = [
  { table: "machines", name: "instance", type: "TEXT" },
  { table: "machines", name: "started_at", type: "TEXT" },
  { table: "machines", name: "name", type: "TEXT" },
  { table: "machines", name: "restart", type: "TEXT" },
  // When a worker's link last dropped, while it's away
  { table: "machines", name: "away_since", type: "TEXT" },
  // Where the worker's config says its System Bridge is
  { table: "machines", name: "system_bridge", type: "TEXT" },
  // Set once it has reported its load, so its next connection waits for that
  { table: "machines", name: "reports_load", type: "INTEGER" },
];
