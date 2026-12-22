/**
 * What model-check recommends, as a pure function of the rankings, the models
 * in the role's lists and what OpenCode serves: for each role, how its
 * listed models score on the role's tasks, and the best few it doesn't list
 * that OpenCode can run. Coding is ordered by FrontierCode, which asks whether
 * a change would be merged, and the other tasks by LiveBench; a role that mixes
 * them goes by the mean of the model's places on each, as their scales differ.
 * LiveBench's coding figure and Arena's sit beside them. Nothing here picks a
 * model: a list changes only when its owner presses Apply.
 */
import {
  type Ranked,
  type Recommendations,
  type RoleRecommendation,
  type Score,
  type SourceId,
  type Task,
  type Unmapped,
} from "@upkeep/api/infra/Recommendations";
import { Profile, type Role } from "@upkeep/api/sessions/Schema";
import { Schema } from "effect";
import { known, knownFor, nameFor, type KnownModel } from "./names.ts";
import type { Board } from "./rankings.ts";

/** How many models outside a role's lists are shown. */
export const othersShown = 3;

/** How far up a ranking a name must be for the table's gaps to be reported. */
export const unmappedWithin = 10;

export const roleTasks: Readonly<Record<Role, ReadonlyArray<Task>>> = {
  builder: ["coding", "long-agentic"],
  researcher: ["research"],
  investigator: ["coding", "reasoning"],
  coordinator: ["long-agentic", "reasoning"],
  quick: ["coding"],
  reviewer: ["coding"],
};

export const roleNotes: Readonly<Partial<Record<Role, string>>> = {
  reviewer:
    "No independent ranking for code review exists. Coding is shown as a stand-in, ordered by FrontierCode.",
};

/** The source whose figures set the order on a task. */
export const orderedBy = (task: Task): SourceId =>
  task === "coding" ? "frontiercode" : "livebench";

const roles: ReadonlyArray<Role> = [
  "coordinator",
  "researcher",
  "investigator",
  "builder",
  "reviewer",
  "quick",
];

/** A model OpenCode serves, as `provider/id`, with what it says of itself. */
export interface Served {
  readonly model: string;
  readonly status?: string | undefined;
  readonly context?: number | undefined;
}

export interface Input {
  readonly boards: ReadonlyArray<Board>;
  /** The models in each role's lists, as `provider/id` with no variant. */
  readonly lists: Readonly<Record<Role, ReadonlyArray<string>>>;
  readonly served: ReadonlyArray<Served>;
}

interface Placed {
  readonly standing: number | undefined;
  readonly ranked: Ranked;
}

const profile = Schema.decodeUnknownSync(Profile);

const scoresOf = (
  row: KnownModel,
  tasks: ReadonlyArray<Task>,
  boards: ReadonlyArray<Board>,
): ReadonlyArray<Score> =>
  tasks.flatMap((task) =>
    boards
      .filter((board) => board.task === task)
      .flatMap((board): ReadonlyArray<Score> => {
        const name = nameFor(board.source, row);
        const found = board.rows.find((each) => each.name === name);

        return name === undefined || found === undefined
          ? []
          : [
              {
                task,
                source: board.source,
                value: found.value,
                rank: found.rank,
                of: board.of,
                ...(found.detail !== undefined && { detail: found.detail }),
              },
            ];
      }),
  );

/**
 * What a model is ordered by, higher first, or nothing when a task's ordering
 * source has no figure for it. Tasks from one source take the mean of its
 * figures; a mix of sources takes the mean of the places, negated.
 */
const standing = (scores: ReadonlyArray<Score>, tasks: ReadonlyArray<Task>) => {
  const found = tasks.flatMap((task) =>
    scores.filter(
      (score) => score.task === task && score.source === orderedBy(task),
    ),
  );

  if (found.length < tasks.length) return undefined;

  const mixed = new Set(found.map((score) => score.source)).size > 1;

  return (
    found.reduce((sum, score) => sum + (mixed ? -score.rank : score.value), 0) /
    found.length
  );
};

/** The model's place on FrontierCode, which splits two on the same standing. */
const codingPlace = (ranked: Ranked) =>
  ranked.scores.find((score) => score.source === "frontiercode")?.rank ??
  Number.MAX_SAFE_INTEGER;

const byStanding = (a: Placed, b: Placed) =>
  (b.standing ?? Number.MIN_SAFE_INTEGER) -
    (a.standing ?? Number.MIN_SAFE_INTEGER) ||
  codingPlace(a.ranked) - codingPlace(b.ranked) ||
  a.ranked.name.localeCompare(b.ranked.name);

const problemOf = (
  models: ReadonlyArray<string>,
  served: ReadonlyMap<string, Served>,
) =>
  models.some((model) => !served.has(model))
    ? ("not-served" as const)
    : models.some((model) => served.get(model)?.status === "deprecated")
      ? ("retired" as const)
      : undefined;

const contextOf = (
  models: ReadonlyArray<string>,
  served: ReadonlyMap<string, Served>,
) => {
  const sizes = models.flatMap((model) => {
    const size = served.get(model)?.context;

    return size === undefined ? [] : [size];
  });

  return sizes.length === 0 ? undefined : Math.min(...sizes);
};

const recommendFor = (
  role: Role,
  input: Input,
  served: ReadonlyMap<string, Served>,
): RoleRecommendation => {
  const tasks = roleTasks[role];
  const inLists = new Set(input.lists[role]);
  const claimed = new Set<string>();
  const listed: Array<Placed> = [];
  const others: Array<Placed> = [];

  for (const row of known) {
    const scores = scoresOf(row, tasks, input.boards);
    const wanted = row.models.filter((model) => inLists.has(model));

    const current = row.models.filter(
      (model) =>
        served.has(model) && served.get(model)?.status !== "deprecated",
    );

    const context = contextOf(
      row.models.filter((model) => served.has(model)),
      served,
    );

    for (const model of wanted) claimed.add(model);

    const [first, ...rest] = wanted.length > 0 ? wanted : current;

    if (first === undefined) continue;

    const problem = wanted.length > 0 ? problemOf(wanted, served) : undefined;

    const ranked: Ranked = {
      name: row.name,
      models: [profile(first), ...rest.map((model) => profile(model))],
      listed: wanted.map((model) => profile(model)),
      scores,
      ...(context !== undefined && { context }),
      ...(problem !== undefined && { problem }),
    };

    if (wanted.length > 0)
      listed.push({ standing: standing(scores, tasks), ranked });
    else if (standing(scores, tasks) !== undefined)
      others.push({ standing: standing(scores, tasks), ranked });
  }

  // A listed model the table doesn't know has no figures, but it's still shown
  for (const model of input.lists[role]) {
    if (claimed.has(model)) continue;

    const problem = problemOf([model], served);
    const context = contextOf([model], served);

    listed.push({
      standing: undefined,
      ranked: {
        name: model,
        models: [profile(model)],
        listed: [profile(model)],
        scores: [],
        ...(context !== undefined && { context }),
        ...(problem !== undefined && { problem }),
      },
    });
  }

  const note = roleNotes[role];

  return {
    role,
    tasks,
    ...(note !== undefined && { note }),
    listed: listed.toSorted(byStanding).map((each) => each.ranked),
    others: others
      .toSorted(byStanding)
      .slice(0, othersShown)
      .map((each) => each.ranked),
  };
};

/** The names near the top of a ranking that the table doesn't have, each once. */
const unmappedOf = (boards: ReadonlyArray<Board>): ReadonlyArray<Unmapped> => {
  const best = new Map<string, Unmapped>();

  for (const board of boards)
    for (const row of board.rows) {
      if (row.rank > unmappedWithin || knownFor(board.source, row.name))
        continue;

      const key = `${board.source}\n${row.name}`;
      const held = best.get(key);

      if (held === undefined || row.rank < held.rank)
        best.set(key, { source: board.source, name: row.name, rank: row.rank });
    }

  return [...best.values()].toSorted(
    (a, b) =>
      a.source.localeCompare(b.source) ||
      a.rank - b.rank ||
      a.name.localeCompare(b.name),
  );
};

/** The record for every role. `sources` and `checkedAt` are the caller's to fill. */
export const recommend = (
  input: Input,
): Pick<Recommendations, "roles" | "unmapped"> => {
  const served = new Map(input.served.map((each) => [each.model, each]));

  return {
    roles: roles.map((role) => recommendFor(role, input, served)),
    unmapped: unmappedOf(input.boards),
  };
};
