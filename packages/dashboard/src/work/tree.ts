/**
 * The work tree the Work sheet shows, as pure functions: Project › Goal ›
 * work built from the three lists, one change from `work.changes` applied to
 * it, and the filtered tree and board views that read the same tree, so the
 * two views can never disagree. Work with no goal, or a goal the tree
 * doesn't know yet, sits in `loose`. A piece of work is in exactly one place.
 */
import type { CoordinatorId, GoalId, RepoSlug, WorkId } from "@upkeep/api/ids";
import type { Goal, Kind, Project, State, Work } from "@upkeep/api/work/Schema";
import { DateTime } from "effect";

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
  readonly coordinator: CoordinatorId | undefined;
  readonly state: State | undefined;
  readonly kind: Kind | undefined;
  readonly repo: RepoSlug | undefined;
}

export const noFilter: Filter = {
  coordinator: undefined,
  state: undefined,
  kind: undefined,
  repo: undefined,
};

/** The board's columns, left to right. */
export const states: ReadonlyArray<State> = [
  "todo",
  "backlog",
  "in-progress",
  "review",
  "done",
];

/** `todo` reads as "needs you". */
export const stateLabel: Readonly<Record<State, string>> = {
  backlog: "Backlog",
  todo: "Needs you",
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

export const matches = (work: Work, filter: Filter) =>
  (filter.coordinator === undefined ||
    work.coordinator === filter.coordinator) &&
  (filter.state === undefined || work.state === filter.state) &&
  (filter.kind === undefined || work.kind === filter.kind) &&
  (filter.repo === undefined || work.repos.includes(filter.repo));

const isFiltering = (filter: Filter) =>
  filter.coordinator !== undefined ||
  filter.state !== undefined ||
  filter.kind !== undefined ||
  filter.repo !== undefined;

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

/** The board: the same tree's work under the filter, by state. */
export const columns = (
  tree: Tree,
  filter: Filter,
): ReadonlyArray<{
  readonly state: State;
  readonly work: ReadonlyArray<Work>;
}> => {
  const all = everyWork(tree).filter((work) => matches(work, filter));

  return states.map((state) => ({
    state,
    work: all.filter((work) => work.state === state),
  }));
};
