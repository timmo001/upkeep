/** The card for a coordinator stopped by a failed turn. */
import type { Held } from "@upkeep/api/held/Schema";

export const stoppedSubject = (session: string) => `stopped:${session}`;

/** Whether words that are none of a card's choices still answer it: they're a message for the stopped session. */
export const takesWords = (item: Held) =>
  item.kind === "failure" &&
  item.about.session !== undefined &&
  item.about.subject === stoppedSubject(item.about.session);
