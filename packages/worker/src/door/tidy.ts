/**
 * Several of the Inbox's Tidy texts as one message, for a coordinator whose
 * earlier sessions were asked and have ended. The Inbox writes a text as
 * paragraphs: what to do, then one per thread, `N. <thread>` and its lines.
 */

const item = /^\d+\. /;

/** What the user, or the agent that asked for it, typed for this Tidy. */
const words = /^(?:The person|An agent) added, for this Tidy:/;

/** The Inbox's note that an agent asked for this Tidy, not the user. */
const fromAgent = /^This message is from another agent/;

/** The sentence telling the session that was asked to write as itself. */
const sessionSentence = / ?[^.\n]*`--session [^`]*`[^.\n]*\./g;

/** The one message for the Tidies `texts`, which went to `sessions` ended sessions. */
export const mergeTidies = (
  texts: ReadonlyArray<string>,
  sessions: number,
): string => {
  const notes = new Set<string>();
  const added = new Set<string>();
  const whole = new Set<string>();
  /** Each thread's lines, each with the ones indented under it. */
  const threads = new Map<string, Set<string>>();

  for (const text of texts) {
    const paragraphs = text.split(/\n\s*\n/);

    for (const paragraph of paragraphs) {
      if (fromAgent.test(paragraph)) notes.add(paragraph);

      if (words.test(paragraph)) added.add(paragraph);

      if (!item.test(paragraph)) continue;

      const [first = "", ...rest] = paragraph.trimEnd().split("\n");
      const thread = first.replace(item, "");
      const lines = threads.get(thread) ?? new Set<string>();

      if (rest.length > 0)
        for (const line of rest.join("\n").split(/\n(?! {5})/)) lines.add(line);

      threads.set(thread, lines);
    }

    if (!paragraphs.some((paragraph) => item.test(paragraph)))
      whole.add(text.replace(sessionSentence, "").trim());
  }

  const asked =
    notes.size === 0
      ? "The user pressed Tidy in the Plannotator Inbox."
      : "A Tidy was sent from the Plannotator Inbox.";

  const went =
    sessions === 1
      ? "It went to an earlier session of yours, which has ended, so it comes to you."
      : `It went to ${sessions} of your earlier sessions, which have ended, so it comes to you once, as one list.`;

  return [
    ...notes,
    `${asked} ${went} Do only what still makes sense, and send no summary.`,
    "Write as yourself: pass no `--session` value from an earlier session. You can't change an earlier session's checklist. If a thread's work is finished, archive it, which settles the old checklists too. If it's still going, bring your own checklist there up to date. You can withdraw an earlier session's question with `supersedes`.",
    ...added,
    ...[...threads].map(([thread, lines], n) =>
      [`${n + 1}. ${thread}`, ...lines].join("\n"),
    ),
    ...whole,
  ].join("\n\n");
};
