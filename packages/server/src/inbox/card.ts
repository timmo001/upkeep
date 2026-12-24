/**
 * The words of a permission's card that the Inbox service changes before it
 * goes: the prompt, which a thread must never have twice, and a line on why
 * the card has a thread of its own. Pure.
 */
import { unlinked } from "@upkeep/api/held/permission-format";

/** The line under `:::question`, which is all the Inbox compares to call a card a repeat. */
const prompt = /^(:::question.*\n)(.*)$/m;

export const promptOf = (card: string) => prompt.exec(card)?.[2] ?? "";

const withPrompt = (card: string, words: string) =>
  card.replace(prompt, (_, open: string) => `${open}${words}`);

/** Whether `sent` is `card` as it went, whatever its prompt was worded as. */
export const sameCard = (card: string, sent: string) =>
  withPrompt(card, promptOf(sent)) === sent;

/** The card with a prompt none of `used` has; `again` says it is still waiting. */
export const askedAs = (
  card: string,
  used: ReadonlySet<string>,
  options: { readonly again: boolean },
) => {
  const asked = promptOf(card);
  const first = options.again ? `${asked} (still waiting)` : asked;

  let words = first;

  for (let count = 2; used.has(words); count++)
    words = options.again
      ? `${asked} (still waiting, ${count})`
      : `${asked} (${count})`;

  return withPrompt(card, words);
};

/** The card with a line after its table of facts. */
export const withNote = (card: string, note: string) =>
  card.replace(
    /^\| --- \| --- \|\n(?:\|.*\n)*/m,
    (table) => `${table}\n${note}\n`,
  );

/** A thread's subject as a link's words, when it has one of its own. */
export const threadName = (id: string, subject: string) => {
  const name =
    subject === id ? "" : subject.replace(/[[\]`*_<>|\\\s]+/g, " ").trim();

  return name === "" ? "open it" : unlinked(name);
};
