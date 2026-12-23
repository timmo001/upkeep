/**
 * The Inbox service's tables, written by S11: thread links, what was sent
 * through a door, the replies already routed (so none is delivered twice) and
 * the one primary door. The store's baseline runs these in its fixed order;
 * no other service reads or writes them.
 */
import type { Column } from "../store/baseline.ts";

export const columns: ReadonlyArray<Column> = [
  // A thread started for one permission, archived with its card
  { table: "inbox_threads", name: "permission_only", type: "INTEGER" },
  // A permission's card as sent: one thread never asks the same words twice
  { table: "inbox_sent", name: "card", type: "TEXT" },
];

export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS inbox_threads (
    id TEXT PRIMARY KEY,
    subject TEXT NOT NULL,
    coordinator TEXT,
    work TEXT,
    session TEXT,
    door TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS inbox_sent (
    key TEXT PRIMARY KEY,
    thread TEXT NOT NULL,
    message TEXT NOT NULL UNIQUE,
    held TEXT,
    session TEXT,
    coordinator TEXT,
    withdrawn INTEGER NOT NULL DEFAULT 0,
    at TEXT NOT NULL
  ) STRICT`,
  "CREATE INDEX IF NOT EXISTS inbox_sent_thread ON inbox_sent (thread)",
  "CREATE INDEX IF NOT EXISTS inbox_sent_held ON inbox_sent (held)",
  `CREATE TABLE IF NOT EXISTS inbox_routed (
    message TEXT PRIMARY KEY,
    door TEXT NOT NULL,
    routed TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS inbox_address (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    url TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS inbox_primary (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    machine TEXT NOT NULL
  ) STRICT`,
];
