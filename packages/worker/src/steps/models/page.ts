/**
 * How the recommendations read in words: the entry model-check files under
 * the wiki's Model choices page, and whether the numbers changed since the
 * last record (the entry is proposed only then). Facts only: what each source
 * says, when, and where the models in the lists stand.
 */
import type {
  Ranked,
  Recommendations,
  Score,
  SourceId,
  Task,
} from "@upkeep/api/infra/Recommendations";
import type { Role } from "@upkeep/api/sessions/Schema";
import { DateTime } from "effect";

const roleNames: Readonly<Record<Role, string>> = {
  coordinator: "Coordinator",
  researcher: "Researcher",
  investigator: "Investigator",
  builder: "Builder",
  reviewer: "Reviewer",
  quick: "Quick",
};

const taskNames: Readonly<Record<Task, string>> = {
  coding: "coding",
  "long-agentic": "long agentic",
  research: "research",
  reasoning: "reasoning",
};

const sourceNames: Readonly<Record<SourceId, string>> = {
  livebench: "LiveBench",
  "arena-agent": "Arena agent",
  "arena-webdev": "Arena web development",
};

const figures: Readonly<Record<SourceId, (value: number) => string>> = {
  livebench: (value) => value.toFixed(1),
  "arena-agent": (value) => value.toFixed(2),
  "arena-webdev": (value) => Math.round(value).toString(),
};

/** A figure as its source states it: LiveBench's out of 100, Arena's agent score to two places, its rating whole. */
export const figure = (score: Pick<Score, "source" | "value">) =>
  figures[score.source](score.value);

const scoresLine = (scores: ReadonlyArray<Score>) => {
  const sources = [...new Set(scores.map((score) => score.source))];

  return sources
    .map((source) => {
      const own = scores.filter((score) => score.source === source);

      const parts =
        source === "livebench"
          ? own.map((score) => `${taskNames[score.task]} ${figure(score)}`)
          : own.map((score) =>
              score.detail === undefined
                ? figure(score)
                : `${figure(score)} at ${score.detail}`,
            );

      return `${sourceNames[source]} ${parts.join(", ")}`;
    })
    .join("; ");
};

const modelLine = (ranked: Ranked) =>
  ranked.scores.length === 0
    ? `${ranked.name} (no figures)`
    : `${ranked.name} (${scoresLine(ranked.scores)})`;

const day = (instant: DateTime.Utc) =>
  new Date(DateTime.toEpochMillis(instant)).toISOString().slice(0, 10);

/** The `Model rankings` entry's text. */
export const wikiEntry = (record: Recommendations) => {
  const sources = record.sources.map(
    (source) =>
      `${source.label}${source.date === undefined ? "" : ` as of ${source.date}`}, read ${day(source.checkedAt)}${source.error === undefined ? "" : ` (the last read failed: ${source.error})`}`,
  );

  return [
    "How the models in each role's lists, and the best few outside them that OpenCode serves, score on the role's tasks, read by model-check from public rankings. The order is the mean of LiveBench's figures for the role's tasks. A figure is not a pick: a role's lists change only when the user changes them in Settings.",
    "",
    `Sources: ${sources.join("; ")}.`,
    "",
    ...record.roles.flatMap((entry) => [
      `- ${roleNames[entry.role]} (${entry.tasks.map((task) => taskNames[task]).join(", ")})${entry.note === undefined ? "" : `. ${entry.note}`}:`,
      `  - In the lists: ${entry.listed.length === 0 ? "none" : entry.listed.map(modelLine).join("; ")}.`,
      `  - Best outside them: ${entry.others.length === 0 ? "none" : entry.others.map(modelLine).join("; ")}.`,
    ]),
    ...(record.unmapped.length === 0
      ? []
      : [
          "",
          `Names near the top of a ranking that Upkeep's table doesn't map to an OpenCode model: ${record.unmapped
            .map(
              (each) =>
                `${each.name} (${sourceNames[each.source]}, rank ${each.rank})`,
            )
            .join("; ")}.`,
        ]),
  ].join("\n");
};

/** What the numbers are, set apart from when they were read: two records with the same one have nothing new to say. */
export const signature = (record: Recommendations) =>
  JSON.stringify({
    sources: record.sources.map((source) => [source.id, source.date]),
    roles: record.roles.map((entry) => [
      entry.role,
      [...entry.listed, ...entry.others].map((ranked) => [
        ranked.name,
        ranked.scores.map((score) => [
          score.source,
          score.task,
          Math.round(score.value * 100),
          score.rank,
        ]),
      ]),
    ]),
  });
