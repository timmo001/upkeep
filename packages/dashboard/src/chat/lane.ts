/**
 * What the composer and the chat say of a session, kept apart from the
 * elements so it can be property-tested: a state in words, the elapsed clock
 * an agent's card shows, and the composer's room over the keyboard.
 */
import type { SessionState } from "@upkeep/api/sessions/Schema";

const words: Record<SessionState, string> = {
  starting: "Starting",
  running: "Working",
  compacting: "Compacting",
  waiting: "Waiting",
  idle: "Idle",
  ended: "Not running",
};

/** A session's state in words, with why when it's still under way and says. */
export const stateWords = (state: SessionState, until: string | undefined) => {
  if (
    until === undefined ||
    until === "" ||
    state === "idle" ||
    state === "ended"
  )
    return words[state];

  // `Starting on Station.` says the state itself
  return until.startsWith(`${words[state]} on `)
    ? until
    : `${words[state]}, ${until}`;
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

/**
 * Whether a phone's keyboard is up: little more than half its screen is left
 * to see. It holds where the page is resized for the keyboard, as in the
 * Android app, and where the keyboard covers it, and pinch-zooming isn't it.
 */
export const keyboardUp = (
  screenHeight: number,
  visible: { readonly height: number; readonly scale: number },
) => visible.height * visible.scale < screenHeight * 0.65;
