/**
 * The order of the queue, shared by `work.queue` and the moves in
 * `work.update`. The user's places order the queued (`todo`) rows; the rest
 * come unblocked first and then newest, by when they were made, so editing a
 * row never moves it. A coordinator's order only swaps its own rows among the
 * places they hold that way.
 */
import type { CoordinatorId, WorkId } from "@upkeep/api/ids";
import {
  Link,
  type Move,
  type Place,
  type Work,
} from "@upkeep/api/work/Schema";
import { DateTime, Order } from "effect";

/** The work that open work blocks, each with one that blocks it: its own `blocks` link to it. */
export const blockers = (all: ReadonlyArray<Work>) => {
  const found = new Map<WorkId, Work>();

  for (const work of all)
    if (work.state !== "done")
      for (const link of work.links)
        if (Link.guards.Work(link) && link.relation === "blocks")
          found.set(link.work, work);

  return found;
};

const isQueued = (work: Work) => work.state === "todo";

/** The lowest place the user set on a queued row, or 0 with none. */
const lastOfUsers = (all: ReadonlyArray<Work>) =>
  all.reduce(
    (last, work) =>
      isQueued(work) && work.place?.by === "user"
        ? Math.max(last, work.place.rank)
        : last,
    0,
  );

/**
 * Where the user's moves put a row, if anywhere. A place with no `by` only
 * keeps a row above one the user placed, so it counts only while one is below.
 */
const usersRank = (work: Work, last: number) => {
  const { place } = work;

  if (!isQueued(work) || place === undefined) return undefined;

  return place.by === "user" || (place.by === undefined && place.rank < last)
    ? place.rank
    : undefined;
};

const inOwnOrder = (work: Work) =>
  isQueued(work) && work.place?.by === "coordinator";

export const inQueue = (all: ReadonlyArray<Work>) => {
  const blocked = blockers(all);
  const last = lastOfUsers(all);

  const rows = all.toSorted(
    Order.combineAll<Work>([
      Order.mapInput(
        Order.Number,
        (work) => usersRank(work, last) ?? Number.MAX_SAFE_INTEGER,
      ),
      Order.mapInput(Order.Number, (work) => (blocked.has(work.id) ? 1 : 0)),
      Order.flip(
        Order.mapInput(Order.Number, (work) =>
          DateTime.toEpochMillis(work.createdAt),
        ),
      ),
      Order.flip(Order.mapInput(Order.String, (work) => work.id)),
    ]),
  );

  const own = new Map<CoordinatorId, Array<Work>>();

  for (const work of rows
    .filter(inOwnOrder)
    .toSorted(
      Order.mapInput(Order.Number, (each: Work) => each.place?.rank ?? 0),
    ))
    own.set(work.coordinator, [...(own.get(work.coordinator) ?? []), work]);

  return rows.map((work) =>
    inOwnOrder(work) ? (own.get(work.coordinator)?.shift() ?? work) : work,
  );
};

/**
 * The places that change when `work` moves, `undefined` for one taken away.
 * The user moves among all queued rows: those above the moved one are kept
 * there. A coordinator moves among its own, and `top` is the top of those.
 * Nothing for a move against any other row.
 */
export const placesAfter = (
  all: ReadonlyArray<Work>,
  work: Work,
  move: Move,
  by: NonNullable<Place["by"]>,
) => {
  const current = all.map((each) => (each.id === work.id ? work : each));

  const rows = inQueue(current).filter(
    (each) =>
      isQueued(each) &&
      (by === "user" || each.coordinator === work.coordinator),
  );

  const others = rows.filter((each) => each.id !== work.id);

  const beside = (id: WorkId, after: 0 | 1) => {
    const at = others.findIndex((each) => each.id === id);

    return at === -1 ? undefined : at + after;
  };

  const index =
    "to" in move
      ? 0
      : "before" in move
        ? beside(move.before, 0)
        : beside(move.after, 1);

  const changed = new Map<WorkId, Place | undefined>();

  if (index === undefined) return changed;

  const queue = others.toSpliced(index, 0, work);

  const set = (each: Work, place: Place | undefined) => {
    if (each.place?.rank !== place?.rank || each.place?.by !== place?.by)
      changed.set(each.id, place);
  };

  if (by === "user") {
    const last = Math.max(
      index,
      queue.findLastIndex(
        (each) => each.id !== work.id && each.place?.by === "user",
      ),
    );

    for (const [position, each] of queue.entries()) {
      const placed = each.id === work.id ? by : each.place?.by;

      if (position <= last)
        set(each, {
          rank: position + 1,
          ...(placed === "user" && { by: placed }),
        });
      else if (placed === undefined) set(each, undefined);
    }

    return changed;
  }

  const last = lastOfUsers(current);

  // The places kept above a user's row go to whichever of its rows are now first
  const kept = rows.flatMap((each) =>
    each.place !== undefined &&
    each.place.by !== "user" &&
    usersRank(each, last) !== undefined
      ? [each.place]
      : [],
  );

  for (const [position, each] of queue
    .filter((each) => each.place?.by !== "user")
    .entries())
    set(
      each,
      kept[position] ?? {
        rank: position - kept.length + 1,
        by: "coordinator",
      },
    );

  return changed;
};
