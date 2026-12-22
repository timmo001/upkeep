/**
 * The elapsed clock an agent's card shows and the composer's room over the
 * keyboard, kept apart from the elements so they can be property-tested.
 */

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
