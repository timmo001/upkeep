/**
 * The commit subjects groundwork's sync gives its changes: an app's copies of
 * what groundwork holds, and groundwork's carry-backs of what an app edited.
 * Pure, so each item is listed once and in order whatever order the sync
 * reported them in.
 */
import { Schema } from "effect";

/** One copy groundwork's sync changed, carried back or flagged. */
export const Change = Schema.Struct({
  app: Schema.String,
  path: Schema.String,
  item: Schema.String,
  change: Schema.Literals(["copied", "carried back", "flagged"]),
  reason: Schema.String,
});

export type Change = typeof Change.Type;

/** The items of a kind of change, each once, sorted. */
export const items = (changes: ReadonlyArray<Change>, kind: Change["change"]) =>
  [
    ...new Set(
      changes.flatMap((change) =>
        change.change === kind ? [change.item] : [],
      ),
    ),
  ].toSorted();

/** The subject for an app's copies or groundwork's carry-backs. */
export const subject = (
  changes: ReadonlyArray<Change>,
  kind: "copied" | "carried back",
) => {
  const named = items(changes, kind).join(", ");

  return kind === "copied"
    ? `Sync ${named} from groundwork`
    : `Carry ${named} edits back from the apps`;
};
