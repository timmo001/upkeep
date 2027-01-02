/**
 * The left column's model, kept apart from the element so it can be
 * property-tested: the active coordinators, each with its open work and the
 * sessions under them nested by `owner.parent`. `buildTree` makes it from the
 * three lists the server answers; `applyLive` keeps it current from the live
 * stream, one session at a time, and gives the tree it would have built from
 * the final snapshot. A session appears once, under the coordinator that owns
 * it (a retired coordinator's under its successor), and never under two
 * parents.
 */
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import type { CoordinatorId, SessionId, WorkId } from "@upkeep/api/ids";
import type { LiveChange } from "@upkeep/api/live/Schema";
import { waitsForRoom, type Session } from "@upkeep/api/sessions/Schema";
import type { State as WorkState, Work } from "@upkeep/api/work/Schema";
import { DateTime, Predicate } from "effect";
import { inOrder, type Home } from "../shell/order.ts";

/** The states of work the left column lists, and the agent cards read a repository from. */
export const openWork: ReadonlyArray<WorkState> = [
  "backlog",
  "todo",
  "in-progress",
  "review",
];

/** What the column shows of one session. */
export interface Row {
  readonly id: SessionId;
  readonly title: string;
  readonly role: string;
  readonly state: string;
  readonly until: string | undefined;
  readonly coordinator: CoordinatorId;
  readonly work: WorkId | undefined;
  readonly parent: SessionId | undefined;
  /** Set by the server when nothing owned the session and it went to General. */
  readonly unowned: boolean;
  /**
   * Where the session runs. The live stream doesn't carry it: it comes from
   * the snapshot or the session's own record, and a live change keeps it.
   */
  readonly directory: string | undefined;
  /** Which machine runs it; the live stream carries it only for some changes, so a live change keeps what was known. */
  readonly machine?: string;
  /** When it started, in milliseconds, which orders the rows. */
  readonly since: number;
  /** When it entered its current state, in milliseconds, which the row's clock counts from: the turn, not the session. */
  readonly stateSince: number;
  /** The tool it's running now, while it runs one. */
  readonly activity?: string;
  /** How much of its context window it has used, 0 to 100. */
  readonly contextPct?: number;
  /** Idle because a turn failed and nothing carried it on. */
  readonly stopped?: boolean;
  /** A start waiting for a machine with room: nothing runs yet, and `machine` is only where it's likely to go. */
  readonly queued?: boolean;
}

export interface Node {
  readonly row: Row;
  readonly children: ReadonlyArray<Node>;
}

export interface Group {
  readonly work: Work;
  readonly sessions: ReadonlyArray<Node>;
}

export interface Branch {
  readonly coordinator: Coordinator;
  /** Open work, each with the sessions started for it. */
  readonly work: ReadonlyArray<Group>;
  /** Sessions with no open work of their own. */
  readonly sessions: ReadonlyArray<Node>;
}

export interface Tree {
  readonly coordinators: ReadonlyArray<Coordinator>;
  readonly work: ReadonlyArray<Work>;
  readonly rows: ReadonlyMap<SessionId, Row>;
  /** A branch for each active coordinator: General, then the home one, then by name. */
  readonly branches: ReadonlyArray<Branch>;
  readonly home: Home;
}

const general = "general";

export const rowOf = (session: Session): Row => ({
  id: session.id,
  title: session.title,
  role: session.role,
  state: session.state,
  until: session.until,
  coordinator: session.owner.coordinator,
  work: session.owner.work,
  parent: session.owner.parent,
  unowned: session.owner.flagged === "unowned",
  directory: session.directory,
  // A start waiting for a machine is on none, whatever the server holds its place with
  ...(!waitsForRoom(session) && { machine: session.machine }),
  since: DateTime.toEpochMillis(session.startedAt),
  stateSince: DateTime.toEpochMillis(session.stateSince ?? session.startedAt),
  ...(session.activity !== undefined && { activity: session.activity }),
  ...(session.contextPct !== undefined && { contextPct: session.contextPct }),
  ...(session.state === "idle" &&
    session.stopped !== undefined && { stopped: true }),
  ...(session.queued === true && { queued: true }),
});

const byAge = (a: Row, b: Row) => a.since - b.since || a.id.localeCompare(b.id);

const sameRow = (a: Row, b: Row) =>
  a.title === b.title &&
  a.role === b.role &&
  a.state === b.state &&
  a.until === b.until &&
  a.coordinator === b.coordinator &&
  a.work === b.work &&
  a.parent === b.parent &&
  a.unowned === b.unowned &&
  a.directory === b.directory &&
  a.machine === b.machine &&
  a.since === b.since &&
  a.stateSince === b.stateSince &&
  a.activity === b.activity &&
  a.contextPct === b.contextPct &&
  a.stopped === b.stopped &&
  a.queued === b.queued;

const order = (coordinators: ReadonlyArray<Coordinator>, home: Home) =>
  inOrder(
    coordinators.filter((coordinator) => coordinator.state === "active"),
    home,
  );

/** The active coordinator that stands for `id`: itself, or its successor along a retired chain. */
const resolver = (coordinators: ReadonlyArray<Coordinator>) => {
  const known = new Map(
    coordinators.map((coordinator) => [coordinator.id, coordinator]),
  );

  return (id: CoordinatorId): CoordinatorId | undefined => {
    let current: CoordinatorId | undefined = id;

    // A chain longer than the list is a cycle
    for (let step = 0; step <= known.size; step++) {
      const coordinator: Coordinator | undefined =
        current === undefined ? undefined : known.get(current);

      if (coordinator === undefined) return undefined;

      if (coordinator.state === "active") return coordinator.id;

      current = coordinator.successor;
    }

    return undefined;
  };
};

const make = (
  coordinators: ReadonlyArray<Coordinator>,
  work: ReadonlyArray<Work>,
  rows: ReadonlyMap<SessionId, Row>,
  home: Home,
): Tree => {
  const resolve = resolver(coordinators);
  const active = order(coordinators, home);

  const open = work
    .filter((item) => item.state !== "done")
    .toSorted(
      (a, b) =>
        DateTime.toEpochMillis(a.createdAt) -
          DateTime.toEpochMillis(b.createdAt) || a.id.localeCompare(b.id),
    );

  const branchOf = new Map<SessionId, CoordinatorId>();

  for (const row of rows.values()) {
    const branch = resolve(row.coordinator);

    if (branch !== undefined) branchOf.set(row.id, branch);
  }

  // A row nests under its parent when the parent is in the same branch and
  // following parents never comes back round
  const parentOf = new Map<SessionId, SessionId>();

  for (const row of rows.values()) {
    if (row.parent === undefined || !branchOf.has(row.id)) continue;

    if (branchOf.get(row.parent) !== branchOf.get(row.id)) continue;

    const seen = new Set<SessionId>([row.id]);
    let up: SessionId | undefined = row.parent;

    while (up !== undefined && !seen.has(up)) {
      seen.add(up);
      up = rows.get(up)?.parent;
    }

    if (up === undefined) parentOf.set(row.id, row.parent);
  }

  const children = new Map<SessionId, Array<Row>>();
  const roots = new Map<CoordinatorId, Array<Row>>();

  for (const row of rows.values()) {
    const branch = branchOf.get(row.id);

    if (branch === undefined) continue;

    const parent = parentOf.get(row.id);

    const into =
      parent === undefined
        ? (roots.get(branch) ?? roots.set(branch, []).get(branch))
        : (children.get(parent) ?? children.set(parent, []).get(parent));

    into?.push(row);
  }

  const node = (row: Row): Node => ({
    row,
    children: (children.get(row.id) ?? []).toSorted(byAge).map(node),
  });

  const branches = active.map((coordinator): Branch => {
    const mine = (roots.get(coordinator.id) ?? []).toSorted(byAge);

    const groups = open.flatMap((item): Array<Group> =>
      resolve(item.coordinator) === coordinator.id
        ? [
            {
              work: item,
              sessions: mine.flatMap((row) =>
                row.work === item.id ? [node(row)] : [],
              ),
            },
          ]
        : [],
    );

    const placed = new Set(groups.map((group) => group.work.id));

    return {
      coordinator,
      work: groups,
      sessions: mine.flatMap((row) =>
        row.work === undefined || !placed.has(row.work) ? [node(row)] : [],
      ),
    };
  });

  return { coordinators, work, rows, branches, home };
};

/** The column's tree from the coordinators, the open work and the sessions that haven't ended. */
export const buildTree = (
  coordinators: ReadonlyArray<Coordinator>,
  work: ReadonlyArray<Work>,
  sessions: ReadonlyArray<Session>,
  home: Home,
): Tree =>
  make(
    coordinators,
    work,
    new Map(
      sessions.flatMap((session): Array<readonly [SessionId, Row]> =>
        session.state === "ended" ? [] : [[session.id, rowOf(session)]],
      ),
    ),
    home,
  );

const sessionKey = "session:";

/**
 * One live change applied. An `Upsert` of a session it knows changes that
 * row; one it doesn't know is added (the server's `unowned` mark isn't in the
 * live stream, so `applySession` corrects it from the session itself). A
 * `Remove` of a session drops that row; changes to runs and checks aren't the
 * column's. A change that leaves the rows as they were returns the same tree.
 */
export const applyLive = (tree: Tree, change: LiveChange): Tree => {
  if (Predicate.isTagged(change, "Remove")) {
    if (!change.key.startsWith(sessionKey)) return tree;

    const found = [...tree.rows.keys()].find(
      (id) => `${sessionKey}${id}` === change.key,
    );

    if (found === undefined) return tree;

    const rows = new Map(tree.rows);

    rows.delete(found);

    return make(tree.coordinators, tree.work, rows, tree.home);
  }

  const { item } = change;

  if (!Predicate.isTagged(item, "Session")) return tree;

  const known = tree.rows.get(item.session);

  if (item.state === "ended") {
    if (known === undefined) return tree;

    const rows = new Map(tree.rows);

    rows.delete(item.session);

    return make(tree.coordinators, tree.work, rows, tree.home);
  }

  const machine = item.machine ?? known?.machine;

  const next: Row = {
    id: item.session,
    title: item.title,
    role: item.role,
    state: item.state,
    until: item.until,
    coordinator: item.coordinator,
    work: item.work,
    parent: item.parent,
    unowned: item.coordinator === general ? (known?.unowned ?? false) : false,
    directory: known?.directory,
    ...(machine !== undefined && { machine }),
    since: known?.since ?? DateTime.toEpochMillis(item.since),
    stateSince:
      item.stateSince === undefined
        ? (known?.stateSince ?? DateTime.toEpochMillis(item.since))
        : DateTime.toEpochMillis(item.stateSince),
    ...(item.activity !== undefined && { activity: item.activity }),
    ...(item.contextPct !== undefined && { contextPct: item.contextPct }),
    ...(item.state === "idle" && item.stopped === true && { stopped: true }),
    ...(item.queued === true && { queued: true }),
  };

  if (known !== undefined && sameRow(known, next)) return tree;

  return make(
    tree.coordinators,
    tree.work,
    new Map(tree.rows).set(item.session, next),
    tree.home,
  );
};

/** A whole session put in, such as one the live stream showed that the tree didn't know. */
export const applySession = (tree: Tree, session: Session): Tree => {
  if (session.state === "ended") {
    if (!tree.rows.has(session.id)) return tree;

    const rows = new Map(tree.rows);

    rows.delete(session.id);

    return make(tree.coordinators, tree.work, rows, tree.home);
  }

  const next = rowOf(session);
  const known = tree.rows.get(session.id);

  if (known !== undefined && sameRow(known, next)) return tree;

  return make(
    tree.coordinators,
    tree.work,
    new Map(tree.rows).set(session.id, next),
    tree.home,
  );
};

/** The coordinators or the open work replaced, such as when the stream says one changed. */
export const withCoordinators = (
  tree: Tree,
  coordinators: ReadonlyArray<Coordinator>,
): Tree => make(coordinators, tree.work, tree.rows, tree.home);

/** The same tree in the order another home coordinator gives. */
export const withHome = (tree: Tree, home: Home): Tree =>
  home === tree.home
    ? tree
    : make(tree.coordinators, tree.work, tree.rows, home);

export const withWork = (tree: Tree, work: ReadonlyArray<Work>): Tree =>
  make(tree.coordinators, work, tree.rows, tree.home);

/** The tree without some sessions, such as the ones being archived, as if they had ended already. */
export const without = (tree: Tree, hidden: ReadonlySet<SessionId>): Tree =>
  hidden.size === 0
    ? tree
    : make(
        tree.coordinators,
        tree.work,
        new Map([...tree.rows].filter(([id]) => !hidden.has(id))),
        tree.home,
      );

/** The branch that draws the session, which is its owner's or the one that took its owner's place. */
export const branchOf = (tree: Tree, id: SessionId): Branch | undefined => {
  const within = (nodes: ReadonlyArray<Node>): boolean =>
    nodes.some((node) => node.row.id === id || within(node.children));

  return tree.branches.find(
    (branch) =>
      within(branch.sessions) ||
      branch.work.some((group) => within(group.sessions)),
  );
};

/** Every row in the tree, once: the rows each branch draws. */
export const placed = (tree: Tree): ReadonlyArray<SessionId> => {
  const ids: Array<SessionId> = [];

  const walk = (nodes: ReadonlyArray<Node>) => {
    for (const each of nodes) {
      ids.push(each.row.id);
      walk(each.children);
    }
  };

  for (const branch of tree.branches) {
    for (const group of branch.work) walk(group.sessions);

    walk(branch.sessions);
  }

  return ids;
};

export const emptyTree: Tree = make([], [], new Map(), undefined);
