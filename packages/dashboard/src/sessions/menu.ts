/**
 * What the left column's session menu offers and what its presets tick, as
 * pure functions so they can be property-tested: the items of a row's menu
 * (right-click, long press, the menu key, the ⋮, and the chat header's ⋮ are
 * all this one list), the presets of the column's Select mode, and which
 * agents are old and idle enough to fold into the "Idle" row. A preset never
 * ticks a session in a turn or a coordinator's own session; a person can
 * still tick an agent by hand.
 */
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import type { SessionId, WorkId } from "@upkeep/api/ids";
import type { Move } from "@upkeep/api/moves/Schema";
import {
  phArchive,
  phArrowsLeftRight,
  phChatCircle,
  phChecks,
  phCopy,
  phCpu,
  phHouse,
  phPencilSimple,
  phStop,
  phTerminal,
  phTerminalWindow,
  phX,
} from "../icons.ts";
import { type Elsewhere, isOnline, machineLabel, noWhere } from "./moves.ts";
import type { Row } from "./tree.ts";

const hour = 60 * 60 * 1000;

const day = 24 * hour;

/** How long an agent has to have been idle before it folds into its group's Idle row. */
export const idleFoldAfter = 6 * hour;

/** What a row's menu can do, by the `value` of its item. */
export type RowAction =
  | "open"
  | "rename"
  | "model"
  | "pin"
  | "focus"
  | "move"
  | "cancel-move"
  | "stop"
  | "copy-id"
  | "copy-resume"
  | "select-like"
  | "archive";

export const rowActionOf = (value: string): RowAction | undefined => {
  switch (value) {
    case "open":
    case "rename":
    case "model":
    case "pin":
    case "focus":
    case "move":
    case "cancel-move":
    case "stop":
    case "copy-id":
    case "copy-resume":
    case "select-like":
    case "archive":
      return value;
    default:
      return undefined;
  }
};

/** The command that resumes a session in OpenCode, as the pre-switch dashboard copied it. */
export const resumeCommand = (session: SessionId) =>
  `opencode2 --session ${session}`;

/** Whether the session is in a turn, which Stop can end: running one, or held up on a permission. */
export const inTurn = (state: string) =>
  state === "running" || state === "waiting";

/** Whether it is mid-work, which no preset ticks: in a turn, starting or compacting. */
const busy = (state: string) =>
  inTurn(state) || state === "compacting" || state === "starting";

/**
 * What a menu is for. A coordinator's is its own session's: it can't be
 * ticked, and archiving it asks first. `pin` is whether the coordinator can go
 * on the home screen, which only the app can do. `machine` is where it runs,
 * when known;
 * `move` the open move that holds it, and `where` what the page knows of the
 * machines, which decide what Move offers.
 */
export interface MenuTarget {
  readonly title: string;
  readonly state: string;
  readonly coordinator: boolean;
  readonly pin?: boolean;
  /** The model it is on, as the model button says it, once it's known. */
  readonly model?: string | undefined;
  readonly machine?: string | undefined;
  readonly move?: Move | undefined;
  readonly where?: Elsewhere;
  /** A start waiting for a machine: nothing runs, so it can only be opened, copied or cancelled. */
  readonly queued?: boolean | undefined;
}

/** Open, the first item of every menu: a coordinator with no session of its own has only this. */
export const openItem: MenuItem = {
  value: "open",
  label: "Open",
  description: "Open this session in the chat",
  icon: phChatCircle,
};

/** The coordinator's shortcut on the home screen: in its menu inside the app, whether or not it has a session. */
export const pinItem: MenuItem = {
  value: "pin",
  label: "Add to home screen",
  icon: phHouse,
};

/**
 * Move, or Cancel move while the session's move is waiting for its machine,
 * or nothing when there is nowhere else to go. Move is greyed out, with why in
 * its description, while the session is moving and while its machine is
 * offline, which the server refuses to move from.
 */
const moveItems = (target: MenuTarget): ReadonlyArray<MenuItem> => {
  const { machine, move } = target;
  const where = target.where ?? noWhere;

  if (move?.state === "waiting")
    return [
      {
        value: "cancel-move",
        label: "Cancel move",
        description: `Waiting for ${machineLabel(where.names, move.to)}; it stays on ${machineLabel(where.names, move.from)}`,
        icon: phX,
      },
    ];

  if (machine === undefined) return [];

  if (move === undefined && !where.targets.some((each) => each !== machine))
    return [];

  const item = {
    value: "move",
    label: "Move to another machine",
    icon: phArrowsLeftRight,
  };

  if (move !== undefined)
    return [
      {
        ...item,
        description:
          move.state === "landed"
            ? `Landed on ${machineLabel(where.names, move.to)}`
            : `Moving to ${machineLabel(where.names, move.to)}`,
        disabled: true,
      },
    ];

  if (!isOnline(where, machine))
    return [
      {
        ...item,
        description: `${machineLabel(where.names, machine)} is offline, so it can move once it's back`,
        disabled: true,
      },
    ];

  return [
    {
      ...item,
      description:
        "Stops a running turn, then moves it with its workers and changes",
    },
  ];
};

/**
 * Rename: greyed out, with why in its description, while the session's machine
 * is offline (the worker renames it in OpenCode) and while an open move holds
 * it, which would carry the old title.
 */
const renameItem = (target: MenuTarget): MenuItem => {
  const { machine, move } = target;
  const where = target.where ?? noWhere;

  const item = {
    value: "rename",
    label: "Rename",
    icon: phPencilSimple,
  };

  if (move !== undefined)
    return {
      ...item,
      description: `It's moving to ${machineLabel(where.names, move.to)}, so it can be renamed once it's there`,
      disabled: true,
    };

  if (machine !== undefined && !isOnline(where, machine))
    return {
      ...item,
      description: `${machineLabel(where.names, machine)} is offline, so it can be renamed once it's back`,
      disabled: true,
    };

  return item;
};

/**
 * Switch model: the model the session is on, and in a turn when a pick takes
 * effect. Greyed out, with why, while the session's machine is offline (the
 * worker switches it in OpenCode) and while an open move holds it.
 */
const modelItem = (target: MenuTarget): MenuItem => {
  const { machine, move, model } = target;
  const where = target.where ?? noWhere;

  const item = {
    value: "model",
    label: "Switch model",
    icon: phCpu,
  };

  if (move !== undefined)
    return {
      ...item,
      description: `It's moving to ${machineLabel(where.names, move.to)}, so its model can be switched once it's there`,
      disabled: true,
    };

  if (machine !== undefined && !isOnline(where, machine))
    return {
      ...item,
      description: `${machineLabel(where.names, machine)} is offline, so its model can be switched once it's back`,
      disabled: true,
    };

  if (model === undefined || model === "unknown/unknown") return item;

  return {
    ...item,
    description: inTurn(target.state)
      ? `${model}. A new one applies from its next step`
      : model,
  };
};

/**
 * Bring to front: opens the session in a Herdr window on a connected desktop,
 * so greyed out, with why, when no desktop is connected or the session's own
 * machine is offline.
 */
const focusItem = (target: MenuTarget): MenuItem => {
  const { machine } = target;
  const where = target.where ?? noWhere;

  const item = {
    value: "focus",
    label: "Bring to front",
    icon: phTerminalWindow,
  };

  if (where.known && where.desktops.length === 0)
    return {
      ...item,
      description: "No Herdr desktop is connected",
      disabled: true,
    };

  if (machine !== undefined && !isOnline(where, machine))
    return {
      ...item,
      description: `${machineLabel(where.names, machine)} is offline, so it can come to the front once it's back`,
      disabled: true,
    };

  return item;
};

const copyIdItem: MenuItem = {
  value: "copy-id",
  label: "Copy session ID",
  icon: phCopy,
};

/** A waiting start's menu: ending it is what drops it before it runs. */
const queuedItems: ReadonlyArray<MenuItem> = [
  openItem,
  copyIdItem,
  {
    value: "archive",
    label: "Cancel start",
    description: "Drops this waiting start before it runs",
    icon: phX,
    separator: true,
    danger: true,
  },
];

/** The items of a session's menu, in the order they show: Open, Rename, Switch model, a coordinator's Add to home screen in the app, Bring to front, Move, Stop while it's in a turn, the copies, Select, and Archive last under a separator. A waiting start has only `queuedItems`. */
export const menuItems = (
  session: SessionId,
  target: MenuTarget,
): ReadonlyArray<MenuItem> =>
  target.queued === true ? queuedItems : liveItems(session, target);

const liveItems = (
  session: SessionId,
  target: MenuTarget,
): ReadonlyArray<MenuItem> => [
  openItem,
  renameItem(target),
  modelItem(target),
  ...(target.coordinator && target.pin === true ? [pinItem] : []),
  focusItem(target),
  ...moveItems(target),
  ...(inTurn(target.state)
    ? [
        {
          value: "stop",
          label: "Stop",
          description: "Stop its running turn",
          icon: phStop,
        },
      ]
    : []),
  copyIdItem,
  {
    value: "copy-resume",
    label: "Copy resume command",
    description: resumeCommand(session),
    icon: phTerminal,
  },
  ...(target.coordinator
    ? []
    : [
        {
          value: "select-like",
          label: "Select all like this",
          description: "Tick every session with this title, to archive",
          icon: phChecks,
        },
      ]),
  {
    value: "archive",
    label: "Archive",
    description: target.coordinator
      ? "Its next message starts a new session"
      : "It leaves the list, with its subagents",
    icon: phArchive,
    separator: true,
    danger: true,
  },
];

/** What a preset in the column's Select menu ticks. */
export type Preset =
  | { readonly kind: "older"; readonly days: number }
  | { readonly kind: "idle" }
  | { readonly kind: "finished" }
  | { readonly kind: "title"; readonly title: string }
  | { readonly kind: "machine"; readonly machine: string };

export const olderThan: ReadonlyArray<{
  readonly days: number;
  readonly label: string;
}> = [
  { days: 1, label: "Older than 1 day" },
  { days: 3, label: "Older than 3 days" },
  { days: 7, label: "Older than 1 week" },
];

/** The preset a Select menu item stands for, by its `value`; `clear` for Clear. */
export const presetOf = (value: string): Preset | "clear" | undefined => {
  if (value === "clear") return "clear";

  if (value === "idle") return { kind: "idle" };

  if (value === "finished") return { kind: "finished" };

  if (value.startsWith("older:"))
    return { kind: "older", days: Number(value.slice("older:".length)) };

  if (value.startsWith("machine:"))
    return { kind: "machine", machine: value.slice("machine:".length) };

  return undefined;
};

/** Whether a preset takes the row: not a coordinator's own session, not a waiting start or mid-work, and what the preset asks. */
const takes = (
  preset: Preset,
  row: Row,
  open: ReadonlySet<WorkId>,
  now: number,
) => {
  if (row.role === "coordinator" || row.queued === true || busy(row.state))
    return false;

  switch (preset.kind) {
    case "older":
      return now - row.stateSince > preset.days * day;
    case "idle":
      return row.state === "idle";
    case "finished":
      return (
        row.state === "idle" && row.work !== undefined && !open.has(row.work)
      );
    case "title":
      return row.title === preset.title;
    case "machine":
      return row.machine === preset.machine;
  }
};

/** The sessions a preset ticks among the rows shown. `open` is the open work, whose workers aren't finished. */
export const presetIds = (
  preset: Preset,
  rows: Iterable<Row>,
  open: ReadonlySet<WorkId>,
  now: number,
): ReadonlyArray<SessionId> =>
  [...rows].flatMap((row) => (takes(preset, row, open, now) ? [row.id] : []));

/** Every machine an agent that can be ticked is on, for "All on <machine>". */
export const machinesOf = (rows: Iterable<Row>): ReadonlyArray<string> =>
  [
    ...new Set(
      [...rows].flatMap((row) =>
        row.role !== "coordinator" &&
        row.queued !== true &&
        row.machine !== undefined
          ? [row.machine]
          : [],
      ),
    ),
  ].toSorted((a, b) => a.localeCompare(b));

/** Whether an agent has been idle long enough to fold away. */
export const staleIdle = (row: Row, now: number) =>
  row.role !== "coordinator" &&
  row.state === "idle" &&
  now - row.stateSince > idleFoldAfter;

/**
 * The one toast an archive ends with: nothing for a single session that went
 * (its row leaving says it), a count for several, and the titles that
 * couldn't be archived, with why, when any.
 */
export const archiveSummary = (
  total: number,
  failed: ReadonlyArray<string>,
  reason: string | undefined,
):
  | { readonly message: string; readonly tone: "success" | "danger" }
  | undefined => {
  if (failed.length === 0)
    return total > 1
      ? { message: `Archived ${total} sessions`, tone: "success" }
      : undefined;

  const done = total - failed.length;

  return {
    message: `${done > 0 ? `Archived ${done}. ` : ""}Couldn't archive ${failed.join(", ")}: ${reason ?? "the server didn't answer"}`,
    tone: "danger",
  };
};
