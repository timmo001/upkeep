/**
 * The catch-up line, put together with no model from facts the server holds:
 * the commits that landed since the point the user last caught up, and how
 * many are live or still not; the work the log says changed, split into what
 * is finished and what moved on (work made since is new, not moved); and the
 * decisions answered since.
 */
import type { CoordinatorId, WorkId } from "@upkeep/api/ids";
import type { CatchUp, Commit } from "@upkeep/api/sidebar";

export interface Facts {
  readonly coordinator: CoordinatorId;
  readonly since: number;
  readonly seen: boolean;
  /** Every commit read, not only those the column lists. */
  readonly commits: ReadonlyArray<Pick<Commit, "at" | "standing">>;
  /** The work the log wrote a row for since, once for each row. */
  readonly touched: ReadonlyArray<WorkId>;
  /** Of those, the work that is done now. */
  readonly done: ReadonlySet<WorkId>;
  /** Of those, the work made since. */
  readonly created: ReadonlySet<WorkId>;
  /** The decisions answered since. */
  readonly answered: number;
}

/** A day: the point a coordinator's catch-up counts from until its user first presses Caught up. */
export const firstLookBackMs = 24 * 60 * 60 * 1000;

export const catchUpOf = (facts: Facts): CatchUp => {
  const landed = facts.commits.filter((commit) => commit.at > facts.since);
  const work = [...new Set(facts.touched)];
  const finished = work.filter((id) => facts.done.has(id)).length;

  const moved = work.filter(
    (id) => !facts.done.has(id) && !facts.created.has(id),
  ).length;

  return {
    coordinator: facts.coordinator,
    since: facts.since,
    seen: facts.seen,
    commits: landed.length,
    live: landed.filter((commit) => commit.standing === "live").length,
    notLive: landed.filter((commit) => commit.standing === "not-live").length,
    finished,
    moved,
    answered: facts.answered,
  };
};
