/**
 * The left column's rows as Groundwork's nav-list items, as a pure function
 * so it can be property-tested: each active coordinator, General first, with
 * the state of its own session on its row and its agents nested under it, and
 * the agents any of them started (OpenCode's own child sessions too) nested
 * under that one, folding like any nav-list row. Every session in the tree
 * is on exactly one row. A state chip names what an agent is doing and for
 * how long it has run; one waiting on a permission shows that instead, so
 * the thing he has to answer is never hidden in the list. Descriptions are
 * not here: they're behind the chat header's About.
 */
import type { NavItem } from "@timmo001/groundwork-ui/gw-nav-list.ts";
import { CoordinatorId, type MessageId, SessionId } from "@upkeep/api/ids";
import { since } from "../live/support.ts";
import type { Branch, Node, Row } from "./tree.ts";
import { capitalised } from "./title.ts";

type Tone = NonNullable<NavItem["chipTone"]>;

export const coordinatorKey = (id: CoordinatorId) => `coordinator:${id}`;

export const sessionKey = (id: SessionId) => `session:${id}`;

/** The session or coordinator a nav-list value names. */
export const parseKey = (value: string) => {
  const [kind, id] = value.split(/:(.*)/s);

  if (id === undefined) return undefined;

  if (kind === "coordinator") return { coordinator: CoordinatorId.make(id) };

  if (kind === "session") return { session: SessionId.make(id) };

  return undefined;
};

const toneOf = (state: string): Tone => {
  if (state === "running" || state === "starting") return "success";

  if (state === "waiting") return "warning";

  if (state === "compacting") return "info";

  return "neutral";
};

/** How long a row has been going, for the states where that is what it's doing. */
const chipOf = (row: Row, asks: number, now: number) => {
  if (asks > 0)
    return {
      chip: asks > 1 ? `permission ×${asks}` : "permission",
      tone: "danger" as const,
    };

  const running =
    row.state === "running" ||
    row.state === "starting" ||
    row.state === "compacting";

  const elapsed = running ? since(row.since, now) : "now";

  return {
    chip: elapsed === "now" ? row.state : `${row.state} ${elapsed}`,
    tone: toneOf(row.state),
  };
};

export interface NavInput {
  readonly branches: ReadonlyArray<Branch>;
  readonly unread: ReadonlyMap<CoordinatorId, ReadonlySet<MessageId>>;
  /** How many open permission prompts each session has asked. */
  readonly asking: ReadonlyMap<SessionId, number>;
  readonly now: number;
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

const rowItem = (
  node: Node,
  input: NavInput,
  coordinator: Branch["coordinator"],
): NavItem => {
  const { row } = node;
  const { chip, tone } = chipOf(row, input.asking.get(row.id) ?? 0, input.now);
  const title = shown(row.title, coordinator);

  return {
    label: row.unowned ? `${title} (unowned)` : title,
    value: sessionKey(row.id),
    chip,
    chipTone: tone,
    children: node.children.map((child) => rowItem(child, input, coordinator)),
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

const counted = (item: NavItem, count: number): NavItem =>
  count === 0 ? item : Object.assign({}, item, { count });

/** Every root of a branch, the ones started for open work and the rest, oldest first. */
const rootsOf = (branch: Branch): ReadonlyArray<Node> =>
  [
    ...branch.work.flatMap((group) => group.sessions),
    ...branch.sessions,
  ].toSorted(
    (a, b) => a.row.since - b.row.since || a.row.id.localeCompare(b.row.id),
  );

export const navOf = (input: NavInput): NavItem[] =>
  input.branches.map((branch): NavItem => {
    const { coordinator } = branch;
    const roots = rootsOf(branch);
    // The coordinator's own session gives its row the state; its agents come under the row
    const own = roots.find((node) => node.row.role === "coordinator");

    const rest = roots.filter((node) => node !== own);
    const unread = input.unread.get(coordinator.id)?.size ?? 0;

    const state =
      own === undefined
        ? undefined
        : chipOf(own.row, input.asking.get(own.row.id) ?? 0, input.now);

    const item: NavItem = {
      label: coordinator.name,
      value: coordinatorKey(coordinator.id),
      children: [
        ...(own?.children ?? []).map((child) =>
          rowItem(child, input, coordinator),
        ),
        ...rest.map((node) => rowItem(node, input, coordinator)),
      ],
      open: true,
    };

    return counted(stated(item, state), unread);
  });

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
