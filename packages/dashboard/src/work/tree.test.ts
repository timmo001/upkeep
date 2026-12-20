/**
 * Properties of the work tree: applying any sequence of work updates to a
 * tree gives the tree built from the final list, a piece of work never sits
 * under two goals (or in two places), a filter shows only what matches and
 * the chips count what pressing them shows, the board holds what the tree
 * does, and a search finds work by its
 * title or id.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  CoordinatorId,
  GoalId,
  ProjectId,
  RepoSlug,
  WorkId,
} from "@upkeep/api/ids";
import type { Goal, Project, State, Work } from "@upkeep/api/work/Schema";
import { defaultFlow } from "@upkeep/api/work/Schema";
import { DateTime, Schema } from "effect";
import { patched } from "../search/patched.ts";
import {
  applyWork,
  buildTree,
  columnsOf,
  countsOf,
  everyWork,
  filtersSet,
  noFilter,
  shown,
  states,
  type Tree,
} from "./tree.ts";

const general = Schema.decodeUnknownSync(CoordinatorId)("general");

const projects: ReadonlyArray<Project> = [
  { id: Schema.decodeUnknownSync(ProjectId)("p0"), title: "P0" },
  { id: Schema.decodeUnknownSync(ProjectId)("p1"), title: "P1" },
];

const goals: ReadonlyArray<Goal> = [0, 1, 2].map((index) => ({
  id: Schema.decodeUnknownSync(GoalId)(`g${index}`),
  project: projects[index % 2]?.id ?? Schema.decodeUnknownSync(ProjectId)("p0"),
  title: `G${index}`,
}));

/** A goal the tree holds, none, or one it doesn't know. */
const goalChoices = [
  ...goals.map((goal) => goal.id),
  undefined,
  Schema.decodeUnknownSync(GoalId)("g-unknown"),
];

interface Row {
  readonly id: number;
  readonly goal: number;
  readonly state: State;
  readonly age: number;
}

const rows = gen.record({
  id: gen.int({ min: 0, max: 6 }),
  goal: gen.int({ min: 0, max: goalChoices.length - 1 }),
  state: gen.constantFrom(...states),
  age: gen.int({ min: 0, max: 4 }),
});

const toWork = (row: Row): Work => {
  const goal = goalChoices[row.goal];

  const work: Work = {
    id: Schema.decodeUnknownSync(WorkId)(`w${row.id}`),
    kind: "task",
    title: `Work ${row.id}`,
    body: "",
    stages: ["build"],
    stage: "build",
    state: row.state,
    stale: false,
    coordinator: general,
    repos: [],
    flow: defaultFlow,
    links: [],
    createdAt: DateTime.makeUnsafe(row.age * 1000),
    updatedAt: DateTime.makeUnsafe(row.age * 1000),
  };

  return goal === undefined ? work : patched(work, { goal });
};

const work = gen.array(rows.map(toWork), { minLength: 0, maxLength: 12 });

const flat = (tree: Tree) => ({
  goals: tree.projects.flatMap((node) =>
    node.goals.map((item) => [
      item.goal.id,
      item.work.map((each) => `${each.id}:${each.state}`),
    ]),
  ),
  loose: tree.loose.map((each) => `${each.id}:${each.state}`),
});

propTest(
  "applying any sequence of updates equals building from the final list",
  property(work, work, (initial, updates) => {
    const start = buildTree(projects, goals, initial);

    const applied = updates.reduce(applyWork, start);

    const latest = new Map<Work["id"], Work>();

    for (const each of [...initial, ...updates]) latest.set(each.id, each);

    const built = buildTree(projects, goals, [...latest.values()]);

    expect(flat(applied)).toEqual(flat(built));
  }),
);

propTest(
  "a piece of work sits in exactly one place",
  property(work, work, (initial, updates) => {
    const tree = updates.reduce(applyWork, buildTree(projects, goals, initial));

    const ids = everyWork(tree).map((each) => each.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(tree.byId.size);
  }),
);

propTest(
  "a filter shows only matching work, and each chip counts what pressing it would show",
  property(work, gen.constantFrom(...states), (list, state) => {
    const tree = buildTree(projects, goals, list);
    const filter = { ...noFilter, states: [state] };

    const inTree = everyWork(shown(tree, filter)).map((each) => each.id);

    for (const id of inTree) expect(tree.byId.get(id)?.state).toBe(state);

    const counts = countsOf(everyWork(tree), noFilter);

    expect(counts.states[state]).toBe(inTree.length);
    expect(Object.values(counts.states).reduce((a, b) => a + b, 0)).toBe(
      tree.byId.size,
    );
  }),
);

propTest(
  "the board holds exactly the work the tree shows under any filter, each card in its state's column, and each column counts what its chip says",
  property(
    work,
    gen.array(gen.constantFrom(...states), { maxLength: 3 }),
    gen.constantFrom("", "work", "w1", "zzz"),
    (list, chosen, query) => {
      const tree = buildTree(projects, goals, list);

      const filter = {
        ...noFilter,
        query,
        states: states.filter((state) => chosen.includes(state)),
      };

      const inTree = everyWork(shown(tree, filter)).map((each) => each.id);
      const board = columnsOf(everyWork(shown(tree, filter)), filter);

      expect(
        board
          .flatMap((column) => column.work.map((each) => each.id))
          .toSorted(),
      ).toEqual(inTree.toSorted());

      expect(board.map((column) => column.state)).toEqual(
        filter.states.length === 0 ? [...states] : filter.states,
      );

      const counts = countsOf(everyWork(tree), filter);

      for (const column of board) {
        for (const each of column.work) expect(each.state).toBe(column.state);

        expect(column.work.length).toBe(counts.states[column.state]);
      }
    },
  ),
);

propTest(
  "the Filters button counts each filter set once: the search, coordinator, states, kind and repo",
  property(
    gen.tuple(
      gen.constantFrom("", "  ", "w1", " w1  work "),
      gen.bool(),
      gen.int({ min: 0, max: 2 }),
      gen.bool(),
      gen.bool(),
    ),
    ([query, coordinator, count, kind, repo]) => {
      const chosen = states.slice(0, count);

      expect(
        filtersSet({
          query,
          coordinator: coordinator ? general : undefined,
          states: chosen,
          kind: kind ? "task" : undefined,
          repo: repo ? RepoSlug.make("timmo001/upkeep") : undefined,
        }),
      ).toEqual(
        [
          query.trim() !== "",
          coordinator,
          chosen.length > 0,
          kind,
          repo,
        ].filter(Boolean).length,
      );
    },
  ),
);

propTest(
  "a search finds work by the words of its title or its id, all of them",
  property(work, gen.int({ min: 0, max: 6 }), (list, n) => {
    const tree = buildTree(projects, goals, list);
    const id = `w${n}`;

    const found = everyWork(
      shown(tree, { ...noFilter, query: ` ${id.toUpperCase()}  work ` }),
    );

    expect(found.map((each) => each.id)).toEqual(
      everyWork(tree)
        .filter((each) => each.id === id)
        .map((each) => each.id),
    );
  }),
);
