/**
 * The Coordinators service's tables, written by S2. The store's baseline runs
 * these in its fixed order; no other service reads or writes them.
 *
 * `remit`, `worker_machines`, `wiki` and `declined` hold JSON. `chain` is the id of the first
 * handover in a message's chain, or the message's own id. `coordinator_tiles`
 * holds each coordinator's status tiles as one JSON array, replaced whole.
 */
import type { Column } from "../store/baseline.ts";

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
  `CREATE TABLE IF NOT EXISTS coordinator_tiles (
    coordinator TEXT PRIMARY KEY,
    tiles TEXT NOT NULL
  ) STRICT`,
];

/**
 * When a checkpoint was asked for and why, when the last one finished, and
 * when checkpoints began for the coordinator (stamped when it's added, or on
 * the first start after the column arrived).
 */
export const columns: ReadonlyArray<Column> = [
  { table: "coordinators", name: "checkpoint_pending_at", type: "TEXT" },
  { table: "coordinators", name: "checkpoint_reason", type: "TEXT" },
  { table: "coordinators", name: "last_checkpoint_at", type: "TEXT" },
  { table: "coordinators", name: "checkpoints_since", type: "TEXT" },
  { table: "coordinators", name: "worker_machines", type: "TEXT" },
  { table: "coordinators", name: "asleep_at", type: "TEXT" },
];
