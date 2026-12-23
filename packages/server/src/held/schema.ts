/**
 * The Held service's tables, written by S5. The store's baseline runs these
 * in its fixed order; no other service reads or writes them.
 */
import type { Column } from "../store/baseline.ts";

export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS held (
    id TEXT PRIMARY KEY,
    key TEXT UNIQUE,
    kind TEXT NOT NULL,
    coordinator TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    recommendation TEXT,
    choices TEXT NOT NULL,
    about TEXT NOT NULL,
    about_work TEXT,
    about_session TEXT,
    about_repo TEXT,
    about_number INTEGER,
    urgent INTEGER NOT NULL,
    area TEXT NOT NULL,
    state TEXT NOT NULL,
    answer TEXT,
    superseded_by TEXT,
    sent_thread TEXT,
    sent_message TEXT,
    created_at TEXT NOT NULL
  ) STRICT`,
  "CREATE INDEX IF NOT EXISTS held_state_coordinator ON held (state, coordinator)",
  "CREATE INDEX IF NOT EXISTS held_about_repo_number ON held (about_repo, about_number)",
  // release-17: 1a. A review item's change, apart from the item so lists stay small
  `CREATE TABLE IF NOT EXISTS held_details (
    held TEXT PRIMARY KEY,
    detail TEXT NOT NULL
  ) STRICT`,
];

/** When an item stopped being open, and who pulled it back and why; unset on items settled before each arrived. */
export const columns: ReadonlyArray<Column> = [
  { table: "held", name: "settled_at", type: "TEXT" },
  { table: "held", name: "pulled_back", type: "TEXT" },
  { table: "held", name: "permission", type: "TEXT" },
];
