/**
 * What the composer shows of a session that is busy, kept apart from the
 * element so it can be property-tested: the label for each state, the elapsed
 * clock, and when the busy stretch is taken to have begun. The server
 * records no time for a state change, so a stretch begins when the page saw
 * the state flip, or, on a page loaded into one, at the last message he sent.
 */
import type { SessionState } from "@upkeep/api/sessions/Schema";

export interface Lane {
  readonly label: string;
  /** Whether a clock runs on it: the session is at work, not waiting on someone. */
  readonly clock: boolean;
}

export const laneOf = (state: SessionState): Lane | undefined => {
  switch (state) {
    case "starting":
      return { label: "Starting", clock: true };
    case "running":
      return { label: "Working", clock: true };
    case "compacting":
      return { label: "Compacting", clock: true };
    case "waiting":
      return { label: "Waiting", clock: false };
    default:
      return undefined;
  }
};

/**
 * When the stretch the session is in began: kept while it stays at work, the
 * moment it's seen to start otherwise, and `loaded` (when the page can say)
 * for a session that was already at work when the page first read it.
 */
export const busySince = (
  was:
    | { readonly state: SessionState; readonly since: number | undefined }
    | undefined,
  state: SessionState,
  now: number,
  loaded: number | undefined,
): number | undefined => {
  if (laneOf(state)?.clock !== true) return undefined;

  if (was === undefined) return Math.min(loaded ?? now, now);

  return laneOf(was.state)?.clock === true ? (was.since ?? now) : now;
};

/** Elapsed time as `45s`, `3m 05s`, `1h 02m`. */
export const clock = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));

  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);

  if (minutes < 60)
    return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;

  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
};

/**
 * How far the keyboard covers the bottom of the page: what is left of the
 * window's height once the visible part and its offset are taken away, when
 * the page isn't pinch-zoomed (zooming shrinks the visible part too) and the
 * gap is more than a toolbar coming and going. Browsers that resize the page
 * for the keyboard leave nothing to subtract.
 */
export const keyboardInset = (
  innerHeight: number,
  visible: {
    readonly height: number;
    readonly offsetTop: number;
    readonly scale: number;
  },
) => {
  const covered = innerHeight - visible.height - visible.offsetTop;

  return visible.scale === 1 && covered > 120 ? covered : 0;
};
