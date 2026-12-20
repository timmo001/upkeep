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

const ageOf = (from: DateTime.Utc, now: DateTime.Utc) => {
  const minutes = Math.max(
    0,
    Math.floor(
      (DateTime.toEpochMillis(now) - DateTime.toEpochMillis(from)) / 60_000,
    ),
  );

  if (minutes < 60) return `${minutes}m`;

  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;

  return `${Math.floor(minutes / (24 * 60))}d`;
};

/** `beyond` is how many more there are than `items` lists, already cut by the server. */
const list = (items: ReadonlyArray<string>, keep: number, beyond = 0) => {
  const hidden = Math.max(0, items.length - keep) + beyond;

  return hidden === 0 ? items : [...items.slice(0, keep), more(hidden)];
};

const section = (title: string, lines: ReadonlyArray<string>) =>
  lines.length === 0 ? [] : [`## ${title}`, ...lines, ""];

const remitLine = (label: string, values: ReadonlyArray<string>) =>
  values.length === 0 ? [] : [`${label}: ${values.join(", ")}`];

const render = (
  brief: Brief,
  messages: Brief["unreadMessages"],
  keep: number,
  now: DateTime.Utc,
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
          `- ${message.kind} ${message.id} from ${message.from} at ${DateTime.formatIso(message.at)}: ${message.body}`,
      ),
    ),
    ...section(
      "Held for him",
      list(
        brief.held.map(
          (item) =>
            `- ${item.id} (${item.kind}, ${ageOf(item.at, now)}): ${item.title}`,
        ),
        keep,
        brief.heldMore,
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

export const renderBrief = (brief: Brief, now: DateTime.Utc): string => {
  const oldestFirst = brief.unreadMessages.toSorted((a, b) =>
    DateTime.toEpochMillis(a.at) < DateTime.toEpochMillis(b.at) ? -1 : 1,
  );

  const fits = (text: string) => text.length < limit;

  for (let dropped = 0; dropped <= oldestFirst.length; dropped++) {
    const text = render(brief, oldestFirst.slice(dropped), Infinity, now);

    if (fits(text)) return text;
  }

  for (const keep of [20, 10, 5, 2, 1, 0]) {
    const text = render(brief, [], keep, now);

    if (fits(text)) return text;
  }

  return `${render(brief, [], 0, now).slice(0, limit - 2)}…`;
};
