/**
 * Renders a coordinator's brief to the text its session starts with, and
 * after every compaction or fresh session: sections in the `Brief`'s field
 * order, the wiki pages as a list, under 4,000 characters. Over that, the
 * oldest unread messages go first, then the lists shorten, and last the text
 * is cut. The log is never in a brief; only these fields are read.
 */
import type { Brief } from "@upkeep/api/coordinators/Schema";
import { DateTime } from "effect";

/** The text is always shorter than this. */
export const limit = 4000;

const more = (hidden: number) => `- ... and ${hidden} more`;

const list = (items: ReadonlyArray<string>, keep: number) =>
  items.length <= keep
    ? items
    : [...items.slice(0, keep), more(items.length - keep)];

const section = (title: string, lines: ReadonlyArray<string>) =>
  lines.length === 0 ? [] : [`## ${title}`, ...lines, ""];

const remitLine = (label: string, values: ReadonlyArray<string>) =>
  values.length === 0 ? [] : [`${label}: ${values.join(", ")}`];

const render = (
  brief: Brief,
  messages: Brief["unreadMessages"],
  keep: number,
) => {
  const { coordinator } = brief;

  return [
    `# ${coordinator.name} (${coordinator.id})`,
    coordinator.description,
    ...remitLine("Repositories", coordinator.remit.repos),
    ...remitLine("Owners", coordinator.remit.ownerGlobs),
    ...remitLine(
      "Paths",
      coordinator.remit.paths.map((entry) => `${entry.repo}/${entry.path}`),
    ),
    ...remitLine("Machines", coordinator.remit.machines),
    ...remitLine("Topics", coordinator.remit.topics),
    "",
    ...section(
      "Other coordinators",
      list(
        brief.others.map(
          (other) => `- ${other.id} (${other.name}): ${other.description}`,
        ),
        keep,
      ),
    ),
    ...section(
      "Open work",
      list(
        brief.openWork.map((work) => `- ${work}`),
        keep,
      ),
    ),
    ...section(
      "Others working on your repositories",
      list(
        brief.othersOnRepos.map(
          (entry) => `- ${entry.work} (${entry.coordinator}) on ${entry.repo}`,
        ),
        keep,
      ),
    ),
    ...section(
      "Unread messages",
      messages.map(
        (message) =>
          `- ${message.kind} from ${message.from} at ${DateTime.formatIso(message.at)}: ${message.body}`,
      ),
    ),
    ...section(
      "Wiki pages",
      list(
        brief.wiki.map((path) => `- ${path}`),
        keep,
      ),
    ),
    brief.prompt,
  ].join("\n");
};

export const renderBrief = (brief: Brief): string => {
  const oldestFirst = brief.unreadMessages.toSorted((a, b) =>
    DateTime.toEpochMillis(a.at) < DateTime.toEpochMillis(b.at) ? -1 : 1,
  );

  const fits = (text: string) => text.length < limit;

  for (let dropped = 0; dropped <= oldestFirst.length; dropped++) {
    const text = render(brief, oldestFirst.slice(dropped), Infinity);

    if (fits(text)) return text;
  }

  for (const keep of [20, 10, 5, 2, 1, 0]) {
    const text = render(brief, [], keep);

    if (fits(text)) return text;
  }

  return `${render(brief, [], 0).slice(0, limit - 2)}…`;
};
