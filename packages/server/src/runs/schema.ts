/**
 * The Runs service's tables, written by S7: open runs, leases, parks, the
 * scheduler's last firings, the pushes runs made, each finished run's result
 * for backoff, and the keys that make `progress` and `finish` safe to repeat.
 * The store's baseline runs these in its fixed order; no other service reads
 * or writes them.
 */
import type { Column } from "../store/baseline.ts";

export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    automation TEXT NOT NULL,
    spec TEXT NOT NULL,
    definition TEXT NOT NULL,
    steps TEXT NOT NULL,
    bindings TEXT NOT NULL,
    coordinator TEXT NOT NULL,
    fired TEXT NOT NULL,
    fired_repo TEXT,
    fired_sha TEXT,
    coalesce_key TEXT,
    merged INTEGER NOT NULL,
    state TEXT NOT NULL,
    hold INTEGER NOT NULL,
    machine TEXT,
    queued_at TEXT NOT NULL,
    deferred_until TEXT,
    lease_machine TEXT,
    lease_until TEXT,
    attempt INTEGER NOT NULL,
    started_at TEXT,
    step INTEGER
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS runs_by_state ON runs (state, queued_at, id)`,
  `CREATE INDEX IF NOT EXISTS runs_by_automation ON runs (automation, state)`,
  `CREATE TABLE IF NOT EXISTS run_parks (
    repo TEXT NOT NULL,
    automation TEXT NOT NULL,
    reason TEXT NOT NULL,
    until TEXT,
    at TEXT NOT NULL,
    PRIMARY KEY (repo, automation)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS run_schedule (
    automation TEXT NOT NULL,
    cron TEXT NOT NULL,
    last TEXT NOT NULL,
    PRIMARY KEY (automation, cron)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS run_pushes (
    run TEXT NOT NULL,
    repo TEXT NOT NULL,
    sha TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS run_pushes_by_time ON run_pushes (at)`,
  `CREATE TABLE IF NOT EXISTS run_recent (
    run TEXT PRIMARY KEY,
    automation TEXT NOT NULL,
    result TEXT NOT NULL,
    queued_at TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS run_recent_by_automation ON run_recent (automation, at)`,
  `CREATE TABLE IF NOT EXISTS run_keys (
    key TEXT PRIMARY KEY,
    run TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT`,
];

/**
 * `lapses` counts the times a lease ran out, apart from `attempt`, which every
 * claim adds to: a run a worker handed back and a machine took again has been
 * claimed twice and has lapsed never. `pinned_at` is set when a hand-back
 * pinned a run that had no machine to the one that carries on with it, and
 * says when, so the pin can be let go if that machine doesn't come back.
 * `started_by_hand` is 1 after Start now on a deferred run, so its window is
 * not asked again when it's claimed, and 2 on the run that settles the user's
 * answer to a review. Either lets its machine take it on battery or full
 * screen.
 */
export const columns: ReadonlyArray<Column> = [
  { table: "runs", name: "lapses", type: "INTEGER NOT NULL DEFAULT 0" },
  { table: "runs", name: "pinned_at", type: "TEXT" },
  {
    table: "runs",
    name: "started_by_hand",
    type: "INTEGER NOT NULL DEFAULT 0",
  },
];
