/**
 * How a session's title reads wherever the dashboard shows it: the first
 * letter capitalised. Display only: the stored title is never rewritten, so
 * the left column, the chat header, the command menu and an agent's popover
 * all call this one function and cannot drift.
 */
export const capitalised = (title: string) =>
  title.replace(/^\p{Ll}/u, (letter) => letter.toUpperCase());
