/**
 * The order of the queue, shared by `work.queue` and the moves in
 * `work.update`: rows with a place by it, the rest unblocked first and then
 * newest. By when it was made, so editing a row never moves it.
 */
import type { WorkId } from "@upkeep/api/ids";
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

export const queueOrder = (all: ReadonlyArray<Work>) => {
  const blocked = blockers(all);

  return Order.combineAll<Work>([
    Order.mapInput(
      Order.Number,
      (work) => work.place?.rank ?? Number.MAX_SAFE_INTEGER,
    ),
    Order.mapInput(Order.Number, (work) => (blocked.has(work.id) ? 1 : 0)),
    Order.flip(
      Order.mapInput(Order.Number, (work) =>
        DateTime.toEpochMillis(work.createdAt),
      ),
    ),
    Order.flip(Order.mapInput(Order.String, (work) => work.id)),
  ]);
};

const isOpen = (work: Work) =>
  work.state !== "done" && work.state !== "backlog";

/**
 * The places that change when `work` moves. Rows above it that had none get
 * one, so they stay above it. A coordinator's move stops under the last row
 * the user placed. Nothing for a move against a row that isn't in the queue.
 */
export const placesAfter = (
  all: ReadonlyArray<Work>,
  work: Work,
  move: Move,
  by: NonNullable<Place["by"]>,
) => {
  const rows = all
    .filter((each) => isOpen(each) && each.id !== work.id)
    .toSorted(queueOrder(all));

  const beside = (id: WorkId, after: 0 | 1) => {
    const at = rows.findIndex((each) => each.id === id);

    return at === -1 ? undefined : at + after;
  };

  let index =
    "to" in move
      ? 0
      : "before" in move
        ? beside(move.before, 0)
        : beside(move.after, 1);

  const changed = new Map<WorkId, Place>();

  if (index === undefined) return changed;

  if (by === "coordinator")
    index = Math.max(
      index,
      rows.findLastIndex((each) => each.place?.by === "user") + 1,
    );

  const queue = rows.toSpliced(index, 0, work);

  const last = Math.max(
    index,
    queue.findLastIndex(
      (each) => each.id !== work.id && each.place !== undefined,
    ),
  );

  for (const [position, each] of queue.slice(0, last + 1).entries()) {
    const rank = position + 1;
    const placed = each.id === work.id ? by : each.place?.by;

    if (each.place?.rank !== rank || each.place.by !== placed)
      changed.set(each.id, {
        rank,
        ...(placed !== undefined && { by: placed }),
      });
  }

  return changed;
};
