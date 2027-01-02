/**
 * The left column's rows as Groundwork's nav-list items, as a pure function
 * so it can be property-tested: each active coordinator, General first, with
 * the state of its own session on its row and its agents nested under it, and
 * the agents any of them started (OpenCode's own child sessions too) nested
 * under that one, folding like any nav-list row. Every session in the tree
 * is on exactly one row. A state chip names what an agent is doing and for
 * how long it has been in that state (this turn, not since it started); one
 * waiting on a permission shows that instead, so
 * the thing he has to answer is never hidden in the list. A row's count is
 * its context use, and a coordinator's also its unread messages. Descriptions are
 * not here: they're behind the chat header's About. An agent's row is named
 * for its repository, as the server lists it (see `names.ts`), with the
 * repository's name above the topic when it isn't the group's own.
 */
import type { NavItem } from "@timmo001/groundwork-ui/gw-nav-list.ts";
import {
  CoordinatorId,
  type MessageId,
  SessionId,
  type WorkId,
} from "@upkeep/api/ids";
import type { Repository } from "@upkeep/api/repositories";
import type { Work } from "@upkeep/api/work/Schema";
import { answering } from "@upkeep/api/held/order";
import type { Held } from "@upkeep/api/held/Schema";
import type { Move } from "@upkeep/api/moves/Schema";
import { waitsForRoom } from "@upkeep/api/sessions/Schema";
import { since } from "../live/support.ts";
import { phCheckCircle, phCircle } from "../icons.ts";
import { needsChip, sheetIconOf } from "../search/options.ts";
import { staleIdle } from "./menu.ts";
import type { Names } from "./moves.ts";
import { badgeOf, repositoryOf, unprefixed } from "./names.ts";
import type { Branch, Node, Row } from "./tree.ts";
import { type Marks, markFor } from "../shell/marks.ts";
import { capitalised } from "./title.ts";

type Tone = NonNullable<NavItem["chipTone"]>;

export const coordinatorKey = (id: CoordinatorId) => `coordinator:${id}`;

export const sessionKey = (id: SessionId) => `session:${id}`;

/** The row that folds a coordinator's agents idle for long into one. */
export const foldKey = (id: CoordinatorId) => `idle:${id}`;

/** The session, coordinator or Idle row a nav-list value names. */
export const parseKey = (value: string) => {
  const [kind, id] = value.split(/:(.*)/s);

  if (id === undefined) return undefined;

  if (kind === "coordinator") return { coordinator: CoordinatorId.make(id) };

  if (kind === "session") return { session: SessionId.make(id) };

  if (kind === "idle") return { fold: CoordinatorId.make(id) };

  return undefined;
};

const toneOf = (state: string): Tone => {
  if (state === "running" || state === "starting") return "success";

  if (state === "waiting") return "warning";

  if (state === "compacting") return "info";

  return "neutral";
};

/**
 * A session's state in words. A waiting start has no machine yet, and says so;
 * one that has been given one says it's starting there.
 */
export const stateWords = (session: {
  readonly state: string;
  readonly queued?: boolean | undefined;
  readonly until?: string | undefined;
}) => {
  if (session.queued !== true) return session.state;

  if (waitsForRoom(session)) return "waiting for a machine";

  // `Starting on Station.`, as the server says it
  return session.until?.replace(/^S/, "s").replace(/\.$/, "") ?? session.state;
};

/** How long a row has been in its state, whatever it is: a row that is idle or waiting shows it too. A session in a move that's going on says where it's moving to, under a permission it asks. */
export const chipOf = (
  row: Row,
  asks: number,
  now: number,
  move?: Move,
  names?: Names,
  answerer?: string,
) => {
  if (asks > 0)
    return {
      chip: asks > 1 ? `permission ×${asks}` : "permission",
      tone: "danger" as const,
    };

  if (move?.state === "moving" || move?.state === "waiting")
    return {
      chip: `${move.state} → ${names?.get(move.to) ?? move.to}`,
      tone: move.state === "waiting" ? ("warning" as const) : ("info" as const),
    };

  if (row.stopped === true)
    return { chip: "stopped with an error", tone: "danger" as const };

  if (answerer !== undefined && row.state === "waiting")
    return { chip: waitingFor(answerer), tone: "neutral" as const };

  const elapsed = since(row.stateSince, now);
  const words = stateWords(row);
  const state = elapsed === "now" ? words : `${words} ${elapsed}`;

  return {
    chip:
      row.state === "running" && row.activity !== undefined
        ? `${state} · ${row.activity}`
        : state,
    tone: toneOf(row.state),
  };
};

export interface NavInput {
  readonly branches: ReadonlyArray<Branch>;
  readonly unread: ReadonlyMap<CoordinatorId, ReadonlySet<MessageId>>;
  /** How many open permission prompts each session has asked. */
  readonly asking: ReadonlyMap<SessionId, number>;
  /** The sessions waiting on a permission their coordinator is answering, by that coordinator. */
  readonly answering?: ReadonlyMap<SessionId, CoordinatorId>;
  /** The repositories the server lists, which agent rows are named after; none when it lists none. */
  readonly repositories: ReadonlyArray<Repository>;
  /** The open work, for the repository a session's work touches. */
  readonly work: ReadonlyArray<Work>;
  /** The open moves, by each session they hold: a row says where it's moving to. */
  readonly moving?: ReadonlyMap<SessionId, Move>;
  /** The names machines are called by, for those that have one: a row's chip says where it's moving to by name. */
  readonly names?: Names;
  readonly now: number;
  /** While selecting: the sessions ticked, each agent's icon showing it. Left out when not selecting. */
  readonly ticked?: ReadonlySet<SessionId>;
  /** The session that's open, which never folds away. */
  readonly keep?: SessionId;
  /** Each coordinator's mark, beside its name; letters for one with none yet. */
  readonly marks?: Marks;
}

const squashed = (text: string) => text.toLowerCase().replaceAll(/[\s-]+/g, "");

/**
 * A title as the left column shows it: without its leading "<prefix>: " when
 * the prefix is the name or id of the coordinator the row is listed under,
 * which the group's heading already says, and with its first letter
 * capitalised either way. Any other prefix stays, and so does the whole title
 * when nothing would be left after the prefix.
 */
export const shown = (title: string, coordinator: Branch["coordinator"]) => {
  const colon = title.indexOf(":");

  if (colon <= 0) return capitalised(title);

  const prefix = squashed(title.slice(0, colon));
  const rest = title.slice(colon + 1).trim();

  return capitalised(
    rest !== "" &&
      (prefix === squashed(coordinator.id) ||
        prefix === squashed(coordinator.name))
      ? rest
      : title,
  );
};

/**
 * A row's label: the topic, and the repository's name above it when it isn't
 * the group's own. Groundwork's nav list has one chip per row, taken by the
 * state, and no slot for a second, so the name is the label's first line.
 */
const labelWith = (badge: string | undefined, topic: string) =>
  badge === undefined ? topic : `${badge}\n${topic}`;

/** How many open permission prompts of the user's each session has asked, from the open held items. */
export const askingBy = (
  items: ReadonlyArray<Held>,
): ReadonlyMap<SessionId, number> => {
  const asking = new Map<SessionId, number>();

  for (const item of items) {
    const session = item.about.session;

    if (item.kind === "permission" && !answering(item) && session !== undefined)
      asking.set(session, (asking.get(session) ?? 0) + 1);
  }

  return asking;
};

/** The sessions waiting only on a permission their coordinator is answering, by that coordinator: one that also asks the user says that instead. */
export const answeringBy = (
  items: ReadonlyArray<Held>,
): ReadonlyMap<SessionId, CoordinatorId> => {
  const asking = askingBy(items);
  const answerers = new Map<SessionId, CoordinatorId>();

  for (const item of items) {
    const session = item.about.session;

    if (
      answering(item) &&
      item.withCoordinator !== undefined &&
      session !== undefined &&
      !asking.has(session)
    )
      answerers.set(session, item.withCoordinator.coordinator);
  }

  return answerers;
};

/** What a session's state reads while its coordinator answers its permission. */
export const waitingFor = (name: string) => `waiting for ${name}`;

/**
 * What an agent is called wherever it's listed: its topic, and the name of
 * its repository above it when that isn't the group's own. The left column's
 * rows and the subagent cards in the chat both read it from here.
 */
export const agentName = (
  row: Row,
  coordinator: Branch["coordinator"],
  repositories: ReadonlyArray<Repository>,
  slugs: ReadonlyArray<string>,
) => {
  const repository = repositoryOf(repositories, {
    title: row.title,
    directory: row.directory,
    slugs,
  });

  return {
    badge: badgeOf(repository, coordinator.name),
    title: shown(unprefixed(row.title, repository), coordinator),
  };
};

/** The name of the coordinator answering a session's permission, when one is. */
const answererOf = (input: NavInput, session: SessionId) => {
  const id = input.answering?.get(session);

  return id === undefined
    ? undefined
    : (input.branches.find((branch) => branch.coordinator.id === id)
        ?.coordinator.name ?? id);
};

const rowItem = (
  node: Node,
  input: NavInput,
  coordinator: Branch["coordinator"],
  slugs: ReadonlyMap<WorkId, ReadonlyArray<string>>,
): NavItem => {
  const { row } = node;

  const { chip, tone } = chipOf(
    row,
    input.asking.get(row.id) ?? 0,
    input.now,
    input.moving?.get(row.id),
    input.names,
    answererOf(input, row.id),
  );

  const { badge, title } = agentName(
    row,
    coordinator,
    input.repositories,
    (row.work === undefined ? undefined : slugs.get(row.work)) ?? [],
  );

  return {
    label: labelWith(badge, row.unowned ? `${title} (unowned)` : title),
    value: sessionKey(row.id),
    ...(input.ticked !== undefined && {
      icon: input.ticked.has(row.id) ? phCheckCircle : phCircle,
    }),
    chip,
    chipTone: tone,
    ...(row.contextPct !== undefined && { count: `${row.contextPct}%` }),
    children: node.children.map((child) =>
      rowItem(child, input, coordinator, slugs),
    ),
    open: true,
  };
};

const stated = (
  item: NavItem,
  state: { readonly chip: string; readonly tone: Tone } | undefined,
): NavItem =>
  state === undefined
    ? item
    : Object.assign({}, item, { chip: state.chip, chipTone: state.tone });

const counted = (item: NavItem, count: string | number): NavItem =>
  count === 0 ? item : Object.assign({}, item, { count });

/**
 * A coordinator row's one count slot: its unread messages as a plain number,
 * its own session's context use with a `%`, and both as "3 · 53%" (unread
 * first, since it's the one he acts on) when both apply.
 */
const countOf = (unread: number, contextPct: number | undefined) => {
  if (contextPct === undefined) return unread;

  return unread === 0 ? `${contextPct}%` : `${unread} · ${contextPct}%`;
};

/** Every root of a branch, the ones started for open work and the rest, oldest first. */
const rootsOf = (branch: Branch): ReadonlyArray<Node> =>
  [
    ...branch.work.flatMap((group) => group.sessions),
    ...branch.sessions,
  ].toSorted(
    (a, b) => a.row.since - b.row.since || a.row.id.localeCompare(b.row.id),
  );

/** A coordinator's own session, the root that gives its row its state. */
export const ownOf = (branch: Branch): Node | undefined =>
  rootsOf(branch).find((node) => node.row.role === "coordinator");

/** Whether an agent and everything under it has been idle long enough to go in the Idle row; one that is open or waiting on a permission never does. */
const foldsAway = (node: Node, input: NavInput): boolean =>
  node.row.id !== input.keep &&
  !input.asking.has(node.row.id) &&
  staleIdle(node.row, input.now) &&
  node.children.every((child) => foldsAway(child, input));

const sessionsIn = (node: Node): number =>
  node.children.reduce((total, child) => total + sessionsIn(child), 1);

export const navOf = (input: NavInput): NavItem[] => {
  const slugs = new Map(input.work.map((item) => [item.id, item.repos]));

  return input.branches.map((branch): NavItem => {
    const { coordinator } = branch;
    const own = ownOf(branch);
    const rest = rootsOf(branch).filter((node) => node !== own);
    const unread = input.unread.get(coordinator.id)?.size ?? 0;

    const state =
      own === undefined
        ? undefined
        : chipOf(
            own.row,
            input.asking.get(own.row.id) ?? 0,
            input.now,
            input.moving?.get(own.row.id),
            input.names,
            answererOf(input, own.row.id),
          );

    // The coordinator's own session gives its row the state; its agents come under the row
    const agents = [...(own?.children ?? []), ...rest];
    const old = agents.filter((node) => foldsAway(node, input));

    // The agents under the row are its own, so only the row has the mark
    const item: NavItem = {
      label: coordinator.name,
      value: coordinatorKey(coordinator.id),
      mark: markFor(input.marks, coordinator.id, coordinator.name),
      children: [
        ...agents.flatMap((node) =>
          old.includes(node) ? [] : [rowItem(node, input, coordinator, slugs)],
        ),
        ...(old.length === 0
          ? []
          : [
              {
                label: `Idle (${old.reduce((total, node) => total + sessionsIn(node), 0)})`,
                value: foldKey(coordinator.id),
                children: old.map((node) =>
                  rowItem(node, input, coordinator, slugs),
                ),
                open: input.ticked !== undefined,
              },
            ]),
      ],
      open: true,
    };

    return counted(stated(item, state), countOf(unread, own?.row.contextPct));
  });
};

/** The ids of every session on the rows, in the order the list shows them. */
export const sessionsOn = (
  items: ReadonlyArray<NavItem>,
): ReadonlyArray<SessionId> =>
  items.flatMap((item) => {
    const parsed = parseKey(item.value ?? "");

    return [
      ...(parsed !== undefined && "session" in parsed ? [parsed.session] : []),
      ...sessionsOn(item.children ?? []),
    ];
  });

/** The sheets the command menu offers, as the column's two nav lists: those always shown, under a Sheets heading, and those kept under Show more. Each has its icon, and Decisions the count that needs the user. */
export const sheetsNav = (
  sheets: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly folded: boolean;
  }>,
  needs: number,
) => {
  const rows = (folded: boolean) =>
    sheets.flatMap((sheet): ReadonlyArray<NavItem> =>
      sheet.folded === folded
        ? [
            {
              label: sheet.title,
              value: sheet.id,
              icon: sheetIconOf(sheet.id),
              ...needsChip(sheet.id, needs),
            },
          ]
        : [],
    );

  return {
    shown: [
      { label: "Sheets", heading: true, children: rows(false) },
    ] satisfies ReadonlyArray<NavItem>,
    folded: rows(true),
  };
};
