/**
 * Pairing's tables, written by S1. The store's baseline runs these in its
 * fixed order; only Infra reads or writes them.
 */
import type { Column } from "../store/baseline.ts";

export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS pairings (
    code TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    machine TEXT,
    expires_at TEXT NOT NULL
  ) STRICT`,
];

/** A light pairing's name and person, which its token takes. */
export const columns: ReadonlyArray<Column> = [
  { table: "pairings", name: "name", type: "TEXT" },
  { table: "pairings", name: "person", type: "TEXT" },
  // Who started it, whose token the new one counts as made by
  { table: "pairings", name: "made_by", type: "TEXT" },
];
