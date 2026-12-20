/**
 * Which of a set of listings the door's watcher makes on this pass. Each
 * listing is a process of its own, so a set that has to come round every
 * `every` is spread over the passes instead of made in one burst: those not
 * made in the last `every`, the longest waiting first, at most a share of the
 * set that finishes a round in `spread` passes. A listing the caller doesn't
 * record as made (a failed one) is still due on the next pass.
 */
export const due = (
  keys: ReadonlyArray<string>,
  last: ReadonlyMap<string, number>,
  now: number,
  every: number,
  spread: number,
): ReadonlyArray<string> =>
  keys
    .flatMap((key, n) => {
      const at = last.get(key) ?? Number.NEGATIVE_INFINITY;

      return now - at >= every ? [{ key, n, at }] : [];
    })
    .toSorted((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.n - b.n))
    .slice(0, Math.ceil(keys.length / spread))
    .map((one) => one.key);
