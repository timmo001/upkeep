/**
 * The Coordinators service's tables, written by S2. The store's baseline runs
 * these in its fixed order; no other service reads or writes them.
 *
 * `remit`, `wiki` and `declined` hold JSON. `chain` is the id of the first
 * handover in a message's chain, or the message's own id.
 */
export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS coordinators (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    remit TEXT NOT NULL,
    session TEXT,
    state TEXT NOT NULL,
    successor TEXT,
    position INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS coordinator_messages (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    work TEXT,
    body TEXT NOT NULL,
    wiki TEXT NOT NULL,
    reply_to TEXT,
    state TEXT NOT NULL,
    declined TEXT,
    read INTEGER NOT NULL,
    at TEXT NOT NULL,
    chain TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS coordinator_messages_to ON coordinator_messages (to_id, read)`,
  `CREATE INDEX IF NOT EXISTS coordinator_messages_chain ON coordinator_messages (chain)`,
];
