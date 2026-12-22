/**
 * Requests from home: one table of messages, a thread per token. Only the
 * Requests service reads or writes it.
 */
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
