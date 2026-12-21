/**
 * The right column's table, `catch_up_seen`: the time each coordinator's user
 * last pressed Caught up, as epoch milliseconds, so every device they open the
 * page on agrees. Nothing else reads or writes it.
 */
export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS catch_up_seen (
    coordinator TEXT PRIMARY KEY,
    seen_at INTEGER NOT NULL
  ) STRICT`,
];
