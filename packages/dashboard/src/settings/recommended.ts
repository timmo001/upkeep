/**
 * The Recommended block of Settings > Models as plain values: what a model's
 * figures say, where Apply can put it, and the list it leaves. Pure, so the
 * wording and the insert are tested without a page. A recommendation only ever
 * reaches a list through Apply, which edits the form and leaves Save to the user.
 */
import type {
  Score,
  Source,
  SourceId,
  Task,
} from "@upkeep/api/infra/Recommendations";

/** A model without its `#variant`, as the rankings and OpenCode name it. */
export const modelOf = (entry: string) => entry.split("#")[0] ?? entry;

const taskNames: Readonly<Record<Task, string>> = {
  coding: "coding",
  "long-agentic": "long agentic",
  research: "research",
  reasoning: "reasoning",
};

const sourceNames: Readonly<Record<SourceId, string>> = {
  livebench: "LiveBench",
  frontiercode: "FrontierCode",
  "arena-agent": "Arena agent",
  "arena-webdev": "Arena web development",
};

export const sourceName = (source: SourceId) => sourceNames[source];

/** The source whose figures model-check orders a task by. */
const orderedBy = (task: Task): SourceId =>
  task === "coding" ? "frontiercode" : "livebench";

/** What sets the order of a role's models, given the tasks it is ranked on. */
export const orderText = (tasks: ReadonlyArray<Task>) => {
  const sources = new Set(tasks.map(orderedBy));

  if (sources.size > 1)
    return `Ordered by the mean of each model's places: ${tasks
      .map((task) => `${taskNames[task]} on ${sourceNames[orderedBy(task)]}`)
      .join(", ")}.`;

  return `Ordered by ${[...sources].map(sourceName).join("")} on ${tasks.map((task) => taskNames[task]).join(" and ")}.`;
};

/** Why a model has no place in the order, when a task's ordering source has no figure for it. */
export const unorderedText = (
  tasks: ReadonlyArray<Task>,
  scores: ReadonlyArray<Score>,
) => {
  const missing = tasks.flatMap((task) =>
    scores.some(
      (score) => score.task === task && score.source === orderedBy(task),
    )
      ? []
      : [`${sourceNames[orderedBy(task)]} ${taskNames[task]}`],
  );

  return missing.length === 0
    ? undefined
    : `Not ordered: no ${missing.join(" or ")} score`;
};

const figures: Readonly<Record<SourceId, (value: number) => string>> = {
  livebench: (value) => value.toFixed(1),
  frontiercode: (value) => value.toFixed(1),
  "arena-agent": (value) => value.toFixed(2),
  "arena-webdev": (value) => Math.round(value).toString(),
};

const ordinal = (n: number) => {
  const tens = n % 100;

  if (tens >= 11 && tens <= 13) return `${n}th`;

  return `${n}${["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
};

/** One figure as its source states it, where it places and, for Arena, the effort it was for. */
export const scoreText = (score: Score) =>
  [
    score.source === "livebench"
      ? `${taskNames[score.task]} ${figures[score.source](score.value)}`
      : `${figures[score.source](score.value)}${score.detail === undefined ? "" : ` at ${score.detail}`}`,
    `(${ordinal(score.rank)} of ${score.of})`,
  ].join(" ");

/** A model's figures, a line for each source that has some. */
export const scoreLines = (scores: ReadonlyArray<Score>) =>
  [...new Set(scores.map((score) => score.source))].map((source) => ({
    source,
    label: sourceNames[source],
    text: scores
      .flatMap((score) => (score.source === source ? [scoreText(score)] : []))
      .join(", "),
  }));

/** A context window as the model picker says it: `432k`, `1M`. */
export const contextText = (tokens: number) =>
  tokens >= 1_000_000
    ? `${Number((tokens / 1_000_000).toFixed(1))}M`
    : `${Math.round(tokens / 1000)}k`;

/** A source's line: what it is, the date its data is from, or why the last read failed. */
export const sourceText = (source: Pick<Source, "label" | "date" | "error">) =>
  `${source.label}${source.date === undefined ? "" : ` as of ${source.date}`}${source.error === undefined ? "" : `, the last read failed: ${source.error}`}`;

export interface Place {
  /** The index the model goes in at: 0 is first. */
  readonly value: string;
  readonly label: string;
}

/** Where Apply can put a model in a list: before everything, or after any entry. */
export const places = (list: ReadonlyArray<string>): ReadonlyArray<Place> =>
  [...list, ""].map((_, index) => ({
    value: String(index),
    label:
      index === 0
        ? "First"
        : `${index === list.length ? "Last, after" : "After"} ${modelOf(list[index - 1] ?? "")}`,
  }));

/** The list with `model` put in at `at`, clamped to the list; one already in it (variant aside) leaves it as it is. */
export const withModelAt = (
  list: ReadonlyArray<string>,
  model: string,
  at: number,
) => {
  if (list.some((entry) => modelOf(entry) === modelOf(model))) return list;

  const index = Math.min(Math.max(0, Math.trunc(at)), list.length);

  return [...list.slice(0, index), model, ...list.slice(index)];
};

/** What the user is told Apply did, in the list's own words. */
export const appliedText = (
  name: string,
  role: string,
  list: ReadonlyArray<string>,
  model: string,
) => {
  const position = list.findIndex((entry) => modelOf(entry) === modelOf(model));

  return position < 0
    ? `${name} is already in the ${role} list.`
    : `${name} is ${ordinal(position + 1)} in the ${role} list. Save to keep it.`;
};
