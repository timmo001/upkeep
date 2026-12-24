/**
 * Requests from home and the user's own messages: one table of messages, by
 * thread (`thread.ts`). Only the Requests service reads or writes them. And one
 * of the attached files (`Files.ts`), each bound once sent: `request_id` is the
 * request, or the message to a session, it went with.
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
  `CREATE TABLE IF NOT EXISTS request_files (
    id TEXT PRIMARY KEY,
    thread TEXT NOT NULL,
    request_id TEXT,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS request_files_thread ON request_files (thread)`,
  `CREATE INDEX IF NOT EXISTS request_files_request ON request_files (request_id)`,
];

/**
 * `suggestions` is a reply's, as JSON; `cleared` marks what was there at a
 * start from scratch. `reply_to` and `interim` are a reply's too. `satellite`,
 * `area` and `conversation` say where a request was spoken, and its replies
 * carry the same. `coordinator` is who a request went to and who wrote a
 * reply; a row without one was General's. `spoken` is a reply in plain words.
 */
export const columns: ReadonlyArray<Column> = [
  { table: "requests", name: "suggestions", type: "TEXT" },
  { table: "requests", name: "cleared", type: "INTEGER NOT NULL DEFAULT 0" },
  { table: "requests", name: "reply_to", type: "TEXT" },
  { table: "requests", name: "interim", type: "INTEGER NOT NULL DEFAULT 0" },
  { table: "requests", name: "satellite", type: "TEXT" },
  { table: "requests", name: "area", type: "TEXT" },
  { table: "requests", name: "conversation", type: "TEXT" },
  { table: "requests", name: "coordinator", type: "TEXT" },
  { table: "requests", name: "spoken", type: "TEXT" },
];
