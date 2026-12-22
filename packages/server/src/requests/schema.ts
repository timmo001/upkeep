/**
 * Requests from home: one table of messages, a thread per token. Only the
 * Requests service reads or writes it.
 */
import type { Column } from "../store/baseline.ts";

export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY,
    thread TEXT NOT NULL,
    author TEXT NOT NULL,
    text TEXT NOT NULL,
    at TEXT NOT NULL,
    work TEXT
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS requests_thread ON requests (thread, id)`,
];

/** `suggestions` is a reply's, as JSON; `cleared` marks what was there at a start from scratch. */
export const columns: ReadonlyArray<Column> = [
  { table: "requests", name: "suggestions", type: "TEXT" },
  { table: "requests", name: "cleared", type: "INTEGER NOT NULL DEFAULT 0" },
];
