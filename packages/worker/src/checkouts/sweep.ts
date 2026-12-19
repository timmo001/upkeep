/**
 * Which worktrees and mirrors to remove, a pure module. `Checkouts` lists
 * what's on disk and deletes what this says; it decides nothing itself.
 * Times are milliseconds from the clock.
 */

export const interval = 6 * 60 * 60 * 1000;
export const worktreeMaxAge = 24 * 60 * 60 * 1000;
export const mirrorMaxAge = 30 * 24 * 60 * 60 * 1000;

export interface ListedWorktree {
  readonly path: string;
  /** The mirror it was made from. */
  readonly mirror: string;
  readonly created: number;
  /** When a kept worktree may go. */
  readonly until?: number;
  /** A running scope still holds it. */
  readonly open: boolean;
}

export interface ListedMirror {
  readonly path: string;
  readonly used: number;
}

export interface Removals {
  readonly worktrees: ReadonlyArray<string>;
  readonly mirrors: ReadonlyArray<string>;
}

/**
 * A worktree goes when no scope holds it and it is either unkept and older
 * than a day, or kept and past its `until`. A mirror unused for 30 days goes
 * when no worktree of it is left.
 */
export const decide = (
  now: number,
  worktrees: ReadonlyArray<ListedWorktree>,
  mirrors: ReadonlyArray<ListedMirror>,
): Removals => {
  const gone = worktrees.filter(
    (each) =>
      !each.open &&
      (each.until === undefined
        ? now - each.created > worktreeMaxAge
        : now > each.until),
  );

  const removed = new Set(gone.map((each) => each.path));

  return {
    worktrees: gone.map((each) => each.path),
    mirrors: mirrors.flatMap((each) =>
      now - each.used > mirrorMaxAge &&
      worktrees.every(
        (other) => other.mirror !== each.path || removed.has(other.path),
      )
        ? [each.path]
        : [],
    ),
  };
};
