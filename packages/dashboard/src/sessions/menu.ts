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
import {
  phArchive,
  phChatCircle,
  phChecks,
  phCopy,
  phStop,
  phTerminalWindow,
} from "../icons.ts";
import type { Row } from "./tree.ts";

const hour = 60 * 60 * 1000;

const day = 24 * hour;

/** How long an agent has to have been idle before it folds into its group's Idle row. */
export const idleFoldAfter = 6 * hour;

/** What a row's menu can do, by the `value` of its item. */
export type RowAction =
  "open" | "stop" | "copy-id" | "copy-resume" | "select-like" | "archive";

export const rowActionOf = (value: string): RowAction | undefined => {
  switch (value) {
    case "open":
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

/** What a menu is for. A coordinator's is its own session's: it can't be ticked, and archiving it asks first. */
export interface MenuTarget {
  readonly title: string;
  readonly state: string;
  readonly coordinator: boolean;
}

/** Open, the first item of every menu: a coordinator with no session of its own has only this. */
export const openItem: MenuItem = {
  value: "open",
  label: "Open",
  description: "Open this session in the chat",
  icon: phChatCircle,
};

/** The items of a session's menu, in the order they show: Open, Stop while it's in a turn, the copies, Select, and Archive last under a separator. */
export const menuItems = (
  session: SessionId,
  target: MenuTarget,
): ReadonlyArray<MenuItem> => [
  openItem,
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
  { value: "copy-id", label: "Copy session ID", icon: phCopy },
  {
    value: "copy-resume",
    label: "Copy resume command",
    description: resumeCommand(session),
    icon: phTerminalWindow,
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

/** Whether a preset takes the row: not a coordinator's own session, not mid-work, and what the preset asks. */
const takes = (
  preset: Preset,
  row: Row,
  open: ReadonlySet<WorkId>,
  now: number,
) => {
  if (row.role === "coordinator" || busy(row.state)) return false;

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
        row.role !== "coordinator" && row.machine !== undefined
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
