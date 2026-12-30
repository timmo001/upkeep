/**
 * Access tokens' tables, written by S1. The store's baseline runs these in
 * its fixed order; only Infra reads or writes them. Only a token secret's
 * SHA-256 is stored.
 */
import type { Column } from "../store/baseline.ts";

export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    scope TEXT NOT NULL,
    machine TEXT,
    secret_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_used TEXT
  ) STRICT`,
  // The last time the user said which sign-ins are theirs: closed while one counts
  `CREATE TABLE IF NOT EXISTS token_claim (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    by_token TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT`,
];

/** A light token's Home Assistant person entity. */
export const columns: ReadonlyArray<Column> = [
  { table: "tokens", name: "person", type: "TEXT" },
  // Who made it and whether it can approve; null is from before either was kept
  { table: "tokens", name: "made_by", type: "TEXT" },
  { table: "tokens", name: "approves", type: "INTEGER" },
];
