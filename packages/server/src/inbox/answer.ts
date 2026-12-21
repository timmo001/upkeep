/**
 * How an inbound answer's words become a held answer, as pure functions: the
 * choice and the note a card's answer carries, and the choice a verdict on a
 * guided review stands for.
 */

/** The choices that send a change back, in the order a verdict's feedback prefers them. */
const feedbackChoices = [
  "send-back",
  "revise-resume",
  "rework",
  "revise-fresh",
] as const;

interface Choosable {
  readonly id: string;
}

/**
 * The choice a verdict is for: Approve is `approve`, and Send feedback the
 * item's way of sending the change back, its recommendation when that is one.
 * Nothing when the item has no such choice, so the verdict stays a comment.
 */
export const choiceOfVerdict = (
  verdict: string,
  choices: ReadonlyArray<Choosable>,
  recommendation: string | undefined,
): string | undefined => {
  const has = (id: string) => choices.some((choice) => choice.id === id);

  if (verdict === "approved") return has("approve") ? "approve" : undefined;

  if (verdict !== "changes_requested") return undefined;

  const wanted = feedbackChoices.find((id) => id === recommendation);

  return [...(wanted === undefined ? [] : [wanted]), ...feedbackChoices].find(
    has,
  );
};

/** An answer's first line, which is what was picked, and the note written with it after a blank line. */
export const splitAnswer = (value: string) => {
  const [first = "", ...rest] = value.split("\n");

  return { pick: first.trim(), note: rest.join("\n").trim() };
};
