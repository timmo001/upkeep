/**
 * The word at the caret that asks for a list in the box: `/` starting the box
 * for commands, and `@` for skills or `#` for things in Upkeep starting any
 * word.
 */
export interface Trigger {
  readonly kind: "/" | "@" | "#";
  /** Where the trigger is in the text. */
  readonly at: number;
  /** From the trigger to the caret. */
  readonly query: string;
}

const command = /^\/(\S*)$/;

const mention = /(?<!\S)([@#])(\S*)$/;

/** Whether the word is `#` and a number, which already names a thing by itself. */
export const isNumber = (trigger: Trigger | undefined) =>
  trigger?.kind === "#" && /^\d+$/.test(trigger.query);

export const readTrigger = (
  text: string,
  caret: number,
): Trigger | undefined => {
  const before = text.slice(0, caret);
  const typed = command.exec(before)?.[1];

  if (typed !== undefined) return { kind: "/", at: 0, query: typed };

  const match = mention.exec(before);
  const kind = match?.[1];

  if (match === null || (kind !== "@" && kind !== "#")) return undefined;

  return { kind, at: match.index, query: match[2] ?? "" };
};
