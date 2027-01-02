/**
 * The Sessions service's tables, written by S9. The store's baseline runs
 * these in its fixed order; no other service reads or writes them.
 *
 * `owner` is the whole owner as JSON; its coordinator, work and run, and the
 * parent session, are columns of their own so they can be filtered and
 * indexed. `sessions_search` is an FTS5 table, which can't be STRICT: `id`
 * is the session it belongs to, kept in step by the service in the same
 * transaction as each write to the title or `why`. `session_starts` keeps a
 * start's key as long as the session it made, `session_says` the keys of
 * his messages (and the dedupe keys of answers and daily checks) for 7 days,
 * and `session_wakes` the wakes waiting on a machine, each with the key its
 * delivery will carry. `session_accepted` holds those OpenCode took mid-turn
 * until the agent has read them, as it drops the rest with a session that's
 * archived. `session_commands` holds what was typed for each
 * message a command made, as long as the session itself, which is never
 * removed: OpenCode keeps only what it expanded to. `session_media` holds what
 * became of each picture or video a reply points at, the file kept for one
 * named by its id in `request_files`. `session_user_words` holds what he wrote
 * to an agent that isn't a coordinator (`userWords.ts`). `session_queued` holds each start waiting for a
 * machine with room: what it was asked with, and the key and machine of the
 * attempt under way, so one cut short by a restart isn't started twice. Its
 * `sessions` row has `queued` set till it launches or ends.
 * `provider_signouts` holds each provider not signed in on a computer
 * (`signedOut.ts`). `model_cooldowns` holds each limited model, by
 * `<provider>/<id>`, until its reset: every start and move skips it till then.
 */
import type { Column } from "../store/baseline.ts";

export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    role TEXT NOT NULL,
    owner TEXT NOT NULL,
    owner_coordinator TEXT NOT NULL,
    owner_work TEXT,
    owner_run TEXT,
    parent TEXT,
    why TEXT NOT NULL,
    until TEXT,
    profile TEXT NOT NULL,
    machine TEXT NOT NULL,
    runner TEXT NOT NULL,
    directory TEXT NOT NULL,
    state TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    replaces TEXT,
    compacted_at TEXT
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS sessions_by_coordinator ON sessions (owner_coordinator)`,
  `CREATE INDEX IF NOT EXISTS sessions_by_work ON sessions (owner_work)`,
  `CREATE INDEX IF NOT EXISTS sessions_by_run ON sessions (owner_run)`,
  `CREATE INDEX IF NOT EXISTS sessions_by_parent ON sessions (parent)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS sessions_search USING fts5 (
    title,
    why,
    id UNINDEXED
  )`,
  `CREATE TABLE IF NOT EXISTS session_starts (
    key TEXT PRIMARY KEY,
    session TEXT,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS session_says (
    key TEXT PRIMARY KEY,
    session TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS session_user_words (
    key TEXT PRIMARY KEY,
    session TEXT NOT NULL,
    coordinator TEXT NOT NULL,
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    at TEXT NOT NULL,
    answered_at TEXT,
    sent TEXT,
    told_at TEXT
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS session_wakes (
    id TEXT PRIMARY KEY,
    session TEXT NOT NULL,
    reason TEXT NOT NULL,
    message TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS session_wakes_by_session ON session_wakes (session, at)`,
  `CREATE TABLE IF NOT EXISTS session_accepted (
    id TEXT PRIMARY KEY,
    session TEXT NOT NULL,
    reason TEXT NOT NULL,
    message TEXT NOT NULL,
    at TEXT NOT NULL,
    files TEXT,
    sent TEXT,
    opencode TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS session_commands (
    session TEXT NOT NULL,
    message TEXT NOT NULL,
    name TEXT NOT NULL,
    text TEXT NOT NULL,
    PRIMARY KEY (session, message)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS session_media (
    session TEXT NOT NULL,
    message TEXT NOT NULL,
    path TEXT NOT NULL,
    status TEXT NOT NULL,
    file TEXT,
    PRIMARY KEY (session, message, path)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS session_queued (
    session TEXT PRIMARY KEY,
    spec TEXT NOT NULL,
    files TEXT,
    attempt_key TEXT,
    attempt_machine TEXT,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS model_cooldowns (
    model TEXT PRIMARY KEY,
    until TEXT NOT NULL,
    reason TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS provider_signouts (
    machine TEXT NOT NULL,
    provider TEXT NOT NULL,
    since TEXT NOT NULL,
    at TEXT NOT NULL,
    until TEXT NOT NULL,
    opencode TEXT,
    PRIMARY KEY (machine, provider)
  ) STRICT`,
];

/** release-17: 3b. What the worker last saw the session on, and its context use. */
export const columns: ReadonlyArray<Column> = [
  { table: "sessions", name: "activity", type: "TEXT" },
  { table: "sessions", name: "context_pct", type: "INTEGER" },
  /** When the session entered its current state, so the left column counts the turn, not the session. */
  { table: "sessions", name: "state_at", type: "TEXT" },
  /** The model list the session was started from (JSON) and the place in it it runs on. */
  { table: "sessions", name: "models", type: "TEXT" },
  { table: "sessions", name: "position", type: "INTEGER" },
  /** The last move a failure made down the list (JSON), for the session view. */
  { table: "sessions", name: "moved", type: "TEXT" },
  { table: "sessions", name: "stopped", type: "TEXT" },
  /** The request files that go with a wake, as a JSON list of ids. */
  { table: "session_wakes", name: "files", type: "TEXT" },
  /** The machines a waiting start was limited to, as a JSON list of ids. */
  { table: "session_queued", name: "machines", type: "TEXT" },
  /** The message a command made, to answer its key with again. */
  { table: "session_says", name: "message", type: "TEXT" },
  /** 1 while a start waits for a machine with room. */
  { table: "sessions", name: "queued", type: "INTEGER" },
  /** What a stored message goes with besides its files, as JSON: its skills, or the command it runs. */
  { table: "session_wakes", name: "sent", type: "TEXT" },
  /** The id OpenCode takes a stored message by, in the session it's on; empty once it moves to another. */
  { table: "session_wakes", name: "opencode", type: "TEXT" },
  /** The model a switch back up the list was sent for and not answered in time. */
  { table: "sessions", name: "switching", type: "TEXT" },
  /** 1 while its model was picked by hand or named in the subagent call, so a changed list doesn't move it. */
  { table: "sessions", name: "picked", type: "INTEGER" },
  /** 1 while a changed list still has to move it. */
  { table: "sessions", name: "follow", type: "INTEGER" },
  /** When the server last set its model; empty on sessions from before this was kept. */
  { table: "sessions", name: "model_at", type: "TEXT" },
  /** Who ended it and why (JSON); empty on sessions from before this was kept. */
  { table: "sessions", name: "ended", type: "TEXT" },
  /** The machine it named and what was against it (JSON), set when it started on another. */
  { table: "sessions", name: "wished", type: "TEXT" },
];
