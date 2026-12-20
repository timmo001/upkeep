/**
 * The work tree the Work sheet shows, as pure functions: Project › Goal ›
 * work built from the three lists, one change from `work.changes` applied to
 * it, the tree under the sheet's filters with how many each state chip and
 * kind would show, and the board's columns of the same shown work. Work with
 * no goal, or a goal the tree doesn't know yet, sits in `loose`. A piece of
 * work is in exactly one place.
 */
import type { CoordinatorId, GoalId, RepoSlug, WorkId } from "@upkeep/api/ids";
import type { Goal, Kind, Project, State, Work } from "@upkeep/api/work/Schema";
import { DateTime } from "effect";
import { matchesQuery, wordsOf } from "../shell/search.ts";

export interface GoalNode {
  readonly goal: Goal;
  readonly work: ReadonlyArray<Work>;
}

export interface ProjectNode {
  readonly project: Project;
  readonly goals: ReadonlyArray<GoalNode>;
}

export interface Tree {
  readonly projects: ReadonlyArray<ProjectNode>;
  /** Work with no goal, or one the tree doesn't hold. */
  readonly loose: ReadonlyArray<Work>;
  readonly byId: ReadonlyMap<WorkId, Work>;
}

export interface Filter {
  /** Words that all have to be in the title or the id. */
  readonly query: string;
  readonly coordinator: CoordinatorId | undefined;
  /** Any of these; none is every state. */
  readonly states: ReadonlyArray<State>;
  readonly kind: Kind | undefined;
  readonly repo: RepoSlug | undefined;
}

export const noFilter: Filter = {
  query: "",
  coordinator: undefined,
  states: [],
  kind: undefined,
  repo: undefined,
};

/** The state chips, left to right. */
export const states: ReadonlyArray<State> = [
  "backlog",
  "todo",
  "in-progress",
  "review",
  "done",
];

export const stateLabel: Readonly<Record<State, string>> = {
  backlog: "Backlog",
  todo: "To do",
  "in-progress": "In progress",
  review: "Review",
  done: "Done",
};

const byAge = (a: Work, b: Work) =>
  DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The goal that holds the work in this tree, or `undefined` for loose work. */
const homeOf = (goals: ReadonlySet<GoalId>, work: Work) =>
  work.goal !== undefined && goals.has(work.goal) ? work.goal : undefined;

const goalIds = (projects: ReadonlyArray<ProjectNode>) =>
  new Set(projects.flatMap((node) => node.goals.map((item) => item.goal.id)));

export const buildTree = (
  projects: ReadonlyArray<Project>,
  goals: ReadonlyArray<Goal>,
  work: ReadonlyArray<Work>,
): Tree => {
  const known = new Set(goals.map((goal) => goal.id));
  const latest = new Map<WorkId, Work>();

  for (const item of work) latest.set(item.id, item);

  const ordered = [...latest.values()].toSorted(byAge);

  return {
    projects: projects.map((project) => ({
      project,
      goals: goals.flatMap((goal) =>
        goal.project === project.id
          ? [
              {
                goal,
                work: ordered.filter((item) => homeOf(known, item) === goal.id),
              },
            ]
          : [],
      ),
    })),
    loose: ordered.filter((item) => homeOf(known, item) === undefined),
    byId: latest,
  };
};

/**
 * One piece of work, new or changed, placed in the tree: it leaves the goal
 * it was in and joins its goal's, ordered by age. Only the goals it left and
 * joined are rebuilt; every other node is the same object.
 */
export const applyWork = (tree: Tree, work: Work): Tree => {
  const known = goalIds(tree.projects);
  const before = tree.byId.get(work.id);
  const from = before === undefined ? undefined : homeOf(known, before);
  const to = homeOf(known, work);

  const place = (list: ReadonlyArray<Work>) =>
    [...list.filter((item) => item.id !== work.id), work].toSorted(byAge);

  const without = (list: ReadonlyArray<Work>) =>
    list.filter((item) => item.id !== work.id);

  const byId = new Map(tree.byId).set(work.id, work);

  const touches = (goal: GoalId | undefined) =>
    goal !== undefined && (goal === from || goal === to);

  const projects = tree.projects.map((node) =>
    node.goals.some((item) => touches(item.goal.id))
      ? {
          project: node.project,
          goals: node.goals.map((item) =>
            touches(item.goal.id)
              ? {
                  goal: item.goal,
                  work:
                    item.goal.id === to ? place(item.work) : without(item.work),
                }
              : item,
          ),
        }
      : node,
  );

  const loose =
    from === undefined || to === undefined
      ? to === undefined
        ? place(tree.loose)
        : without(tree.loose)
      : tree.loose;

  return { projects, loose, byId };
};

/** Whether the goal the work names is one the tree doesn't hold, so the goals need a reload. */
export const needsGoals = (tree: Tree, work: Work) =>
  work.goal !== undefined && !goalIds(tree.projects).has(work.goal);

type Facet = "query" | "coordinator" | "states" | "kind" | "repo";

/** Whether the work passes the filter, leaving out one facet, for the counts of what that facet would show. */
const passes = (work: Work, filter: Filter, except?: Facet) =>
  (except === "query" ||
    matchesQuery(`${work.title} ${work.id}`, filter.query)) &&
  (except === "coordinator" ||
    filter.coordinator === undefined ||
    work.coordinator === filter.coordinator) &&
  (except === "states" ||
    filter.states.length === 0 ||
    filter.states.includes(work.state)) &&
  (except === "kind" ||
    filter.kind === undefined ||
    work.kind === filter.kind) &&
  (except === "repo" ||
    filter.repo === undefined ||
    work.repos.includes(filter.repo));

export const matches = (work: Work, filter: Filter) => passes(work, filter);

/** How many of the filters are set: the search, the coordinator, the states, the kind and the repo, each counted once. */
export const filtersSet = (filter: Filter) =>
  [
    wordsOf(filter.query).length > 0,
    filter.coordinator !== undefined,
    filter.states.length > 0,
    filter.kind !== undefined,
    filter.repo !== undefined,
  ].filter(Boolean).length;

const isFiltering = (filter: Filter) => filtersSet(filter) > 0;

/** The tree under the filter: matching work only, and with a filter on, no empty goal or project. */
export const shown = (tree: Tree, filter: Filter): Tree => {
  if (!isFiltering(filter)) return tree;

  const projects = tree.projects.flatMap((node) => {
    const goals = node.goals
      .map((item) => ({
        goal: item.goal,
        work: item.work.filter((work) => matches(work, filter)),
      }))
      .filter((item) => item.work.length > 0);

    return goals.length === 0 ? [] : [{ project: node.project, goals }];
  });

  return {
    projects,
    loose: tree.loose.filter((work) => matches(work, filter)),
    byId: tree.byId,
  };
};

/** Every piece of work in the tree, in tree order. */
export const everyWork = (tree: Tree): ReadonlyArray<Work> => [
  ...tree.projects.flatMap((node) => node.goals.flatMap((item) => item.work)),
  ...tree.loose,
];

/**
 * The board: work the tree shows under the filter, by state, in the chips'
 * order. With state chips on, only those states have a column.
 */
export const columnsOf = (
  work: ReadonlyArray<Work>,
  filter: Filter,
): ReadonlyArray<{
  readonly state: State;
  readonly work: ReadonlyArray<Work>;
}> =>
  states.flatMap((state) =>
    filter.states.length === 0 || filter.states.includes(state)
      ? [{ state, work: work.filter((each) => each.state === state) }]
      : [],
  );

export interface Counts {
  readonly states: Readonly<Record<State, number>>;
  readonly kinds: Readonly<Record<Kind, number>>;
  readonly coordinators: Readonly<Record<string, number>>;
}

/** What each chip, kind and coordinator would show with the rest of the filter kept, so a press never lands on nothing. */
export const countsOf = (all: ReadonlyArray<Work>, filter: Filter): Counts => {
  const coordinators: Record<string, number> = {};

  for (const work of all)
    if (passes(work, filter, "coordinator"))
      coordinators[work.coordinator] =
        (coordinators[work.coordinator] ?? 0) + 1;

  const ofStates = all.filter((work) => passes(work, filter, "states"));
  const ofKinds = all.filter((work) => passes(work, filter, "kind"));

  return {
    states: {
      backlog: ofStates.filter((work) => work.state === "backlog").length,
      todo: ofStates.filter((work) => work.state === "todo").length,
      "in-progress": ofStates.filter((work) => work.state === "in-progress")
        .length,
      review: ofStates.filter((work) => work.state === "review").length,
      done: ofStates.filter((work) => work.state === "done").length,
    },
    kinds: {
      task: ofKinds.filter((work) => work.kind === "task").length,
      bug: ofKinds.filter((work) => work.kind === "bug").length,
      feature: ofKinds.filter((work) => work.kind === "feature").length,
      research: ofKinds.filter((work) => work.kind === "research").length,
    },
    coordinators,
  };
};
