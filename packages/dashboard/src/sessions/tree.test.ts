/**
 * Properties of the left column's tree: applying live changes one at a time
 * gives the tree built from the final snapshot, and no session appears more
 * than once, so never under two parents. Sessions point at parents among all
 * of them, cycles included, which the tree must survive.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Coordinator } from "@upkeep/api/coordinators/Schema";
import { CoordinatorId } from "@upkeep/api/ids";
import { LiveChange, LiveItem } from "@upkeep/api/live/Schema";
import { Session } from "@upkeep/api/sessions/Schema";
import { Work } from "@upkeep/api/work/Schema";
import { Schema } from "effect";
import {
  applyLive,
  applySession,
  buildTree,
  placed,
  type Tree,
  withHome,
} from "./tree.ts";

const remit = {
  repos: [],
  ownerGlobs: [],
  paths: [],
  machines: [],
  topics: [],
};

const coordinators = [
  { id: "general", name: "General", state: "active" },
  { id: "ha", name: "Home Assistant", state: "active" },
  { id: "upkeep", name: "Upkeep", state: "active" },
  { id: "old", name: "Old", state: "retired", successor: "upkeep" },
].map((each) =>
  Schema.decodeUnknownSync(Coordinator)({
    ...each,
    description: "",
    remit,
  }),
);

const owners = ["general", "ha", "upkeep", "old", "gone"];

const works = [
  { id: "w1", coordinator: "ha", state: "in-progress" },
  { id: "w2", coordinator: "upkeep", state: "todo" },
  { id: "w3", coordinator: "old", state: "review" },
  { id: "w4", coordinator: "upkeep", state: "done" },
].map((each, index) =>
  Schema.decodeUnknownSync(Work)({
    ...each,
    kind: "task",
    title: each.id,
    body: "",
    stages: [],
    stale: false,
    repos: [],
    flow: { research: "full", agents: "separate", review: true, push: "push" },
    links: [],
    createdAt: new Date(index * 1000).toISOString(),
    updatedAt: new Date(index * 1000).toISOString(),
  }),
);

const workIds = ["w1", "w2", "w3", "w4", "w9"];

const states = [
  "starting",
  "running",
  "waiting",
  "idle",
  "compacting",
  "ended",
];

const roles = ["coordinator", "researcher", "builder", "quick"];

const ids = Array.from({ length: 8 }, (_, index) => `s${index}`);

const fields = gen.record({
  title: gen.constantFrom("a", "b", "c"),
  role: gen.constantFrom(...roles),
  state: gen.constantFrom(...states),
  until: gen.option(gen.constantFrom("waiting on CI", "asked you")),
  coordinator: gen.constantFrom(...owners),
  work: gen.option(gen.constantFrom(...workIds)),
  parent: gen.option(gen.constantFrom(...ids)),
});

interface Value {
  readonly title: string;
  readonly role: string;
  readonly state: string;
  readonly until: string | null;
  readonly coordinator: string;
  readonly work: string | null;
  readonly parent: string | null;
}

type Op =
  | { readonly kind: "upsert"; readonly id: string; readonly value: Value }
  | { readonly kind: "remove"; readonly id: string };

const sessionOf = (id: string, at: number, flagged: boolean, value: Value) =>
  Schema.decodeUnknownSync(Session)({
    id,
    title: value.title,
    role: value.role,
    owner: {
      coordinator: value.coordinator,
      ...(value.work !== null && { work: value.work }),
      ...(value.parent !== null && { parent: value.parent }),
      ...(flagged && { flagged: "unowned" }),
    },
    why: "",
    ...(value.until !== null && { until: value.until }),
    profile: "stand-in/worker",
    machine: "worker-a",
    runner: "headless",
    directory: "/work",
    state: value.state,
    startedAt: new Date(at * 1000).toISOString(),
  });

const snapshotGen = gen.array(gen.tuple(gen.bool(), fields), {
  minLength: 0,
  maxLength: ids.length,
});

const changeGen = gen.oneOf(
  gen.record({
    kind: gen.constant("upsert"),
    id: gen.constantFrom(...ids),
    value: fields,
  }),
  gen.record({ kind: gen.constant("remove"), id: gen.constantFrom(...ids) }),
);

const initial = (snapshot: ReadonlyArray<readonly [boolean, Value]>) =>
  snapshot.flatMap(([flagged, value], index) => {
    const session = sessionOf(`s${index}`, index, flagged, value);

    return session.state === "ended" ? [] : [session];
  });

interface Applied {
  readonly change: LiveChange;
  readonly sessions: ReadonlyMap<string, Session>;
}

/**
 * The change the server's live stream would carry for a session, and the
 * sessions it leaves: the stream drops a session that has ended.
 */
const apply = (sessions: ReadonlyMap<string, Session>, op: Op): Applied => {
  const next = new Map(sessions);

  if (op.kind === "remove") {
    next.delete(op.id);

    return {
      change: LiveChange.cases.Remove.make({ key: `session:${op.id}` }),
      sessions: next,
    };
  }

  const known = sessions.get(op.id);
  const index = ids.indexOf(op.id);

  const session = sessionOf(
    op.id,
    index,
    known?.owner.flagged === "unowned" && op.value.coordinator === "general",
    op.value,
  );

  if (session.state === "ended") next.delete(op.id);
  else next.set(op.id, session);

  const change = LiveChange.cases.Upsert.make({
    item: LiveItem.cases.Session.make({
      coordinator: session.owner.coordinator,
      ...(session.owner.work !== undefined && { work: session.owner.work }),
      why: session.why,
      ...(session.until !== undefined && { until: session.until }),
      since: session.startedAt,
      session: session.id,
      title: session.title,
      role: session.role,
      state: session.state,
      ...(session.owner.parent !== undefined && {
        parent: session.owner.parent,
      }),
    }),
  });

  return { change, sessions: next };
};

/**
 * What the column does with a live change: the stream doesn't carry a
 * session's directory, so one the tree didn't know is completed from the
 * server's own record of it.
 */
const live = (
  tree: Tree,
  step: Applied,
  id: string,
  before: ReadonlyMap<string, Session>,
) => {
  const next = applyLive(tree, step.change);
  const session = step.sessions.get(id);

  return before.has(id) || session === undefined
    ? next
    : applySession(next, session);
};

const rows = (tree: Tree) =>
  [...tree.rows.values()].toSorted((a, b) => a.id.localeCompare(b.id));

propTest(
  "a live change to a session the snapshot had keeps its directory",
  property(snapshotGen, gen.constantFrom(...states), (snapshot, state) => {
    const sessions = new Map(
      initial(snapshot).map((session) => [session.id, session]),
    );

    let tree = buildTree(coordinators, works, [...sessions.values()], null);

    for (const [id, session] of sessions) {
      tree = applyLive(
        tree,
        apply(sessions, {
          kind: "upsert",
          id,
          value: {
            title: session.title,
            role: session.role,
            state,
            until: null,
            coordinator: session.owner.coordinator,
            work: session.owner.work ?? null,
            parent: session.owner.parent ?? null,
          },
        }).change,
      );
    }

    for (const row of tree.rows.values()) expect(row.directory).toBe("/work");
  }),
);

propTest(
  "applying live changes one by one gives the tree built from the final snapshot",
  property(
    gen.tuple(
      snapshotGen,
      gen.array(changeGen, { minLength: 0, maxLength: 12 }),
    ),
    ([snapshot, ops]) => {
      let sessions: ReadonlyMap<string, Session> = new Map(
        initial(snapshot).map((session) => [session.id, session]),
      );

      let tree = buildTree(coordinators, works, [...sessions.values()], null);

      for (const op of ops) {
        const step = apply(sessions, op);

        tree = live(tree, step, op.id, sessions);
        sessions = step.sessions;
      }

      const built = buildTree(
        coordinators,
        works,
        [...sessions.values()],
        null,
      );

      expect(tree.branches).toEqual(built.branches);
      expect(rows(tree)).toEqual(rows(built));
    },
  ),
);

propTest(
  "a session is drawn once, under one parent, and never a retired coordinator's own branch",
  property(snapshotGen, (snapshot) => {
    const tree = buildTree(coordinators, works, initial(snapshot), null);
    const drawn = placed(tree);

    expect(new Set(drawn).size).toBe(drawn.length);

    for (const branch of tree.branches)
      expect(branch.coordinator.state).toBe("active");

    expect(
      tree.branches.map((branch) => String(branch.coordinator.id)),
    ).toEqual(["general", "ha", "upkeep"]);
  }),
);

test("the home coordinator follows General, unless none is picked or it's retired", () => {
  const listed = (tree: Tree) =>
    tree.branches.map((branch) => String(branch.coordinator.id));

  const built = buildTree(coordinators, works, [], null);
  const picked = withHome(built, CoordinatorId.make("upkeep"));

  expect(listed(picked)).toEqual(["general", "upkeep", "ha"]);
  expect(listed(withHome(picked, null))).toEqual(["general", "ha", "upkeep"]);
  expect(listed(withHome(picked, CoordinatorId.make("old")))).toEqual([
    "general",
    "ha",
    "upkeep",
  ]);
});

propTest(
  "every session that hasn't ended and has an owner is drawn, once, through changes too",
  property(
    gen.tuple(
      snapshotGen,
      gen.array(changeGen, { minLength: 0, maxLength: 12 }),
    ),
    ([snapshot, ops]) => {
      let sessions: ReadonlyMap<string, Session> = new Map(
        initial(snapshot).map((session) => [session.id, session]),
      );

      let tree = buildTree(coordinators, works, [...sessions.values()], null);

      for (const op of ops) {
        const step = apply(sessions, op);

        tree = applyLive(tree, step.change);
        sessions = step.sessions;
      }

      const drawn = placed(tree);

      expect(new Set(drawn).size).toBe(drawn.length);

      const expected = [...sessions.values()]
        .flatMap((session) =>
          session.state === "ended" || session.owner.coordinator === "gone"
            ? []
            : [session.id],
        )
        .toSorted();

      expect(drawn.toSorted()).toEqual(expected);
    },
  ),
);

propTest(
  "an unowned session is drawn under General and nowhere else",
  property(snapshotGen, (snapshot) => {
    const flagged = snapshot.map(
      ([unowned, value]): readonly [boolean, Value] => [
        unowned,
        { ...value, coordinator: "general", work: null, parent: null },
      ],
    );

    const tree = buildTree(coordinators, works, initial(flagged), null);

    const general = tree.branches.find(
      (branch) => branch.coordinator.id === "general",
    );

    const others = tree.branches.filter(
      (branch) => branch.coordinator.id !== "general",
    );

    for (const branch of others) expect(branch.sessions).toEqual([]);

    const shown = new Set(general?.sessions.map((node) => node.row.id));

    for (const row of tree.rows.values())
      if (row.unowned) expect(shown.has(row.id)).toBe(true);
  }),
);

propTest(
  "a session reassigned from General by a live change is no longer marked unowned",
  property(
    gen.tuple(
      fields,
      gen.constantFrom("ha", "upkeep", "old"),
      gen.constantFrom("running", "waiting", "idle"),
    ),
    ([value, owner, state]) => {
      const base = {
        ...value,
        coordinator: "general",
        work: null,
        parent: null,
        state,
      };

      const sessions: ReadonlyMap<string, Session> = new Map([
        ["s0", sessionOf("s0", 0, true, base)],
      ]);

      const tree = buildTree(coordinators, works, [...sessions.values()], null);

      expect([...tree.rows.values()].map((row) => row.unowned)).toEqual([true]);

      const moved = applyLive(
        tree,
        apply(sessions, {
          kind: "upsert",
          id: "s0",
          value: { ...base, coordinator: owner },
        }).change,
      );

      expect([...moved.rows.values()].map((row) => row.unowned)).toEqual([
        false,
      ]);
    },
  ),
);
