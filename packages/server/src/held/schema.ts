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
  // One row per permission request, apart from `held`: most get no card of
  // their own to keep, and the audit reads them for 90 days
  `CREATE TABLE IF NOT EXISTS permission_records (
    session TEXT NOT NULL,
    request TEXT NOT NULL,
    machine TEXT NOT NULL,
    asked_at TEXT NOT NULL,
    asked TEXT NOT NULL,
    kind TEXT,
    required INTEGER NOT NULL,
    ended_at TEXT,
    ended TEXT,
    lasting TEXT,
    standing TEXT,
    PRIMARY KEY (session, request)
  ) STRICT`,
  "CREATE INDEX IF NOT EXISTS permission_records_asked ON permission_records (asked_at)",
  "CREATE INDEX IF NOT EXISTS permission_records_kind ON permission_records (kind, asked_at)",
  // Lasting answers to permissions. A removed one stays, as records name it
  `CREATE TABLE IF NOT EXISTS standing_answers (
    id TEXT PRIMARY KEY,
    match TEXT NOT NULL,
    action TEXT NOT NULL,
    kinds TEXT NOT NULL,
    hash TEXT,
    shown TEXT,
    resources TEXT,
    folder TEXT,
    reach TEXT NOT NULL,
    repos TEXT,
    owner TEXT,
    label TEXT NOT NULL,
    source TEXT NOT NULL,
    held TEXT,
    created_at TEXT NOT NULL,
    used_at TEXT,
    removed_at TEXT
  ) STRICT`,
  // When a kind of permission was last raised as coming up too often
  `CREATE TABLE IF NOT EXISTS permission_raised (
    kind TEXT PRIMARY KEY,
    at TEXT NOT NULL
  ) STRICT`,
];

/** When an item stopped being open, and who pulled it back and why; unset on items settled before each arrived. */
export const columns: ReadonlyArray<Column> = [
  { table: "held", name: "settled_at", type: "TEXT" },
  { table: "held", name: "pulled_back", type: "TEXT" },
  { table: "held", name: "permission", type: "TEXT" },
  // A permission a coordinator has before the user: who, when it goes to the
  // user anyway, and why it went
  { table: "held", name: "with_coordinator", type: "TEXT" },
  { table: "held", name: "ask_user_at", type: "TEXT" },
  { table: "held", name: "passed_on", type: "TEXT" },
  // The one machine an answer for a folder is for
  { table: "standing_answers", name: "machine", type: "TEXT" },
  // The agent or the work an answer ends with
  { table: "standing_answers", name: "session", type: "TEXT" },
  { table: "standing_answers", name: "work", type: "TEXT" },
];
