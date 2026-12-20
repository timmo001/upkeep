/**
 * When a coordinator's checkpoint is due: the pure rule over facts the server
 * reads, so the trigger, the model and the property tests share it. A
 * checkpoint fires when the coordinator's session is idle, a work item became
 * done since the last checkpoint (or since checkpoints began), nothing on
 * that work is still running or waits on the user, no checkpoint is pending
 * and the last one was more than ten minutes ago.
 */
export const checkpointSpacing = 10 * 60_000;

/** A checkpoint asked for and not taken in this long is dropped. */
export const checkpointExpiry = 15 * 60_000;

/** A finished work item, and what still hangs on it. */
export interface Finished {
  /** When it became done, in ms. */
  readonly doneAt: number;
  /** Its sessions that haven't ended. */
  readonly live: number;
  /** Its open held items, and those about one of its sessions. */
  readonly held: number;
}

export interface CheckpointFacts {
  readonly now: number;
  /** The coordinator's current session is idle. */
  readonly idle: boolean;
  /** A running subagent sits under the coordinator's session. */
  readonly runningBelow: boolean;
  /** A checkpoint was asked for and isn't taken yet, in ms. */
  readonly pendingAt: number | undefined;
  /** When the last one finished, in ms. */
  readonly lastAt: number | undefined;
  /** What counts as newly done: the last checkpoint, or when checkpoints began for the coordinator. */
  readonly since: number;
  readonly finished: ReadonlyArray<Finished>;
}

export const checkpointDue = (facts: CheckpointFacts) =>
  facts.idle &&
  !facts.runningBelow &&
  (facts.pendingAt === undefined ||
    facts.now - facts.pendingAt >= checkpointExpiry) &&
  (facts.lastAt === undefined ||
    facts.now - facts.lastAt > checkpointSpacing) &&
  facts.finished.some(
    (work) => work.doneAt > facts.since && work.live === 0 && work.held === 0,
  );
