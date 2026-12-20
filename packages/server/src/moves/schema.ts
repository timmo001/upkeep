/**
 * The Moves service's table, written by Part G (release-17: 3m). The store's
 * baseline runs it in its fixed order; no other service reads or writes it.
 *
 * `sessions` is the whole tree as JSON once it's packed, parents first;
 * `members` the Upkeep workers that go with the session, found when the move
 * starts; `progress` what has been done, so a move picks up where it stopped.
 * The pack itself isn't here: it's a file the server keeps until the move is
 * over (`Packs.ts`).
 */
export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS session_moves (
    id TEXT PRIMARY KEY,
    session TEXT NOT NULL,
    title TEXT NOT NULL,
    from_machine TEXT NOT NULL,
    to_machine TEXT NOT NULL,
    state TEXT NOT NULL,
    sessions TEXT NOT NULL,
    members TEXT NOT NULL,
    message TEXT,
    progress TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS session_moves_by_state ON session_moves (state)`,
];
