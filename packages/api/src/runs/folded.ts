import type { Run } from "./Schema.ts";

/**
 * What a waiting run's line ends with to say how many firings cancelling it
 * would drop along with it, or nothing.
 */
export const foldedText = ({ state, merged }: Run) =>
  (state === "queued" || state === "deferred") && merged > 0
    ? `, ${merged} more folded in`
    : "";
