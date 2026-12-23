/**
 * The lines a message ends with for what was attached from Upkeep, each with
 * what an agent needs to open it.
 */
import type { PendingItem } from "./outbox.ts";

const labels: Readonly<Record<PendingItem["kind"], string>> = {
  work: "Work",
  pull: "Pull request",
  issue: "Issue",
  decision: "Decision",
  wiki: "Wiki",
  run: "Run",
  commit: "Commit",
  view: "View",
};

// Titles come from anyone, and OpenCode runs a !`…` in a command's text as
// shell, so no backtick gets through
const plain = (words: string) =>
  words.replaceAll("`", "'").replace(/\s+/g, " ").trim();

export const itemLines = (items: ReadonlyArray<PendingItem>) =>
  items.length === 0
    ? ""
    : [
        "From Upkeep:",
        ...items.map(
          (each) =>
            `- ${labels[each.kind]}: ${plain(each.title)} (${plain(each.id)})`,
        ),
      ].join("\n");

/** The text with the items' lines at its end, after a blank line. */
export const withItems = (text: string, items: ReadonlyArray<PendingItem>) =>
  [text, itemLines(items)].filter((part) => part !== "").join("\n\n");

/** What was typed, from a text `withItems` made. */
export const withoutItems = (
  text: string,
  items: ReadonlyArray<PendingItem>,
) => {
  const lines = itemLines(items);

  return lines === "" || !text.endsWith(lines)
    ? text
    : text.slice(0, -lines.length).trimEnd();
};
