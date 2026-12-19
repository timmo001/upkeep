/**
 * The Automations service's tables, written by S6: the definitions' index,
 * his on/off switch, the files that don't parse now, and what steps keep
 * between runs. The store's baseline runs these in its fixed order; no other
 * service reads or writes them.
 */
export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS automations (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    spec TEXT NOT NULL,
    definition TEXT NOT NULL,
    coordinator TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS automation_state (
    id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL,
    set_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS automation_issues (
    path TEXT PRIMARY KEY,
    issues TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS automation_step_state (
    automation TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (automation, key)
  ) STRICT`,
];
