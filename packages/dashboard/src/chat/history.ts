/**
 * The composer's prompt history, as a terminal or OpenCode keeps it, kept
 * apart from the element so it can be property-tested: what was sent before
 * (and a draft cleared with Escape), oldest first, and walking back through
 * it with ArrowUp and forward with
 * ArrowDown. Walking back sets the draft aside; walking forward past the
 * newest brings it back, so recalling a message never loses what was being
 * written.
 */

/** The most messages kept to recall. */
export const historyLimit = 50;

/** Where the walk through the history is: `index` 0 is the newest message, -1 not walking. */
export interface Recall {
  readonly index: number;
  /** The draft that was there before the walk began. */
  readonly saved: string;
}

export const idle: Recall = { index: -1, saved: "" };

/** What a step puts in the box, and where the caret goes so the next press keeps walking. */
export interface Step {
  readonly text: string;
  readonly recall: Recall;
  readonly caret: "start" | "end";
}

/** A message just sent, added as the newest; a repeat of the newest is not added again. */
export const remember = (history: ReadonlyArray<string>, text: string) => {
  const sent = text.trim();

  if (sent === "" || history.at(-1) === sent) return history;

  return [...history, sent].slice(-historyLimit);
};

/** A draft cleared with Escape, set aside as the newest entry so ArrowUp brings it back; an earlier copy of it moves up rather than repeating. */
export const setAside = (history: ReadonlyArray<string>, text: string) => {
  const draft = text.trim();

  return draft === ""
    ? history
    : remember(
        history.filter((each) => each !== draft),
        draft,
      );
};

/** ArrowUp: the next older message, or nothing at the oldest. */
export const older = (
  history: ReadonlyArray<string>,
  recall: Recall,
  draft: string,
): Step | undefined => {
  const index = recall.index + 1;
  const text = history[history.length - 1 - index];

  if (text === undefined) return undefined;

  return {
    text,
    recall: { index, saved: recall.index === -1 ? draft : recall.saved },
    caret: "start",
  };
};

/** ArrowDown: the next newer message, then the draft that was set aside; nothing when not walking. */
export const newer = (
  history: ReadonlyArray<string>,
  recall: Recall,
): Step | undefined => {
  if (recall.index === -1) return undefined;

  if (recall.index === 0)
    return { text: recall.saved, recall: idle, caret: "end" };

  const index = recall.index - 1;

  return {
    text: history[history.length - 1 - index] ?? recall.saved,
    recall: { index, saved: recall.saved },
    caret: "end",
  };
};
