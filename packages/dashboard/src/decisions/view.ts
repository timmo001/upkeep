/**
 * What Decisions shows, as pure functions over the held items: which of them
 * are visible under the personal/work split and the coordinator filter, and
 * how one change from `held.changes` lands in the list. Both work on the
 * server's own `HeldOrder`, so the list is in the same order wherever it was
 * built, and a change moves or removes one item without loading anything.
 */
import { heldOrder } from "@upkeep/api/held/order";
import type {
  Choice,
  Held,
  HeldKind,
  PermissionScope,
} from "@upkeep/api/held/Schema";
import type { CoordinatorId } from "@upkeep/api/ids";

export const kindLabel: Readonly<Record<HeldKind, string>> = {
  decision: "Decision",
  permission: "Permission",
  review: "Review",
  failure: "Failure",
  output: "Output",
  "wiki-change": "Wiki change",
  "unowned-session": "Unowned session",
  "asks-you": "Asks you",
  landing: "Landing",
};

/** "Allow for" takes one of these. */
export const scopes: ReadonlyArray<{
  readonly id: PermissionScope;
  readonly label: string;
}> = [
  { id: "these-repos", label: "These repos" },
  { id: "all-repos", label: "All repos" },
  { id: "globally", label: "Globally" },
];

/** A permission's answers, as the decision settles them: three allows, and Deny set apart. */
export const permissionGroups = (choices: ReadonlyArray<Choice>) => ({
  allow: choices.filter((choice) => choice.id.startsWith("allow-")),
  deny: choices.filter((choice) => choice.id === "deny"),
  other: choices.filter(
    (choice) => !choice.id.startsWith("allow-") && choice.id !== "deny",
  ),
});

/** How long ago, in the words the sheet uses. */
export const ageText = (nowMs: number, thenMs: number) => {
  const minutes = Math.max(0, Math.floor((nowMs - thenMs) / 60_000));

  if (minutes < 1) return "just now";

  if (minutes < 60) return `${minutes} min ago`;

  const hours = Math.floor(minutes / 60);

  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
};

export type Split = "personal" | "work" | "all";

export interface Filter {
  /** His own pick of the split; unset follows the default. */
  readonly split: Split | undefined;
  /** Only this coordinator's items, when he asks for it. */
  readonly coordinator: CoordinatorId | undefined;
}

export interface WorkTime {
  /** `Settings.quietFollowsWorkTime`. */
  readonly follows: boolean;
  /** `runs.workTime`: work time now, and he isn't away. */
  readonly working: boolean;
}

/** The split Decisions opens on: work time's, or All when it doesn't follow it. */
export const defaultSplit = (workTime: WorkTime): Split =>
  workTime.follows ? (workTime.working ? "work" : "personal") : "all";

export const splitOf = (filter: Filter, workTime: WorkTime): Split =>
  filter.split ?? defaultSplit(workTime);

/** The open items under the filter, in `HeldOrder`. Nothing closed ever shows. */
export const visible = (
  items: ReadonlyArray<Held>,
  filter: Filter,
  workTime: WorkTime,
): ReadonlyArray<Held> => {
  const split = splitOf(filter, workTime);

  return heldOrder(
    items.filter(
      (item) =>
        item.state === "open" &&
        (split === "all" || item.area === split) &&
        (filter.coordinator === undefined ||
          item.coordinator === filter.coordinator),
    ),
  );
};

/**
 * One change from `held.changes` applied to the open items, kept in
 * `HeldOrder`: a new or changed open item is placed by it, and an answered,
 * superseded or withdrawn one leaves. A change that touches nothing here
 * hands the same list back, so nothing redraws.
 */
export const applyHeld = (
  list: ReadonlyArray<Held>,
  held: Held,
): ReadonlyArray<Held> => {
  const present = list.some((item) => item.id === held.id);

  if (held.state !== "open")
    return present ? list.filter((item) => item.id !== held.id) : list;

  return heldOrder([...list.filter((item) => item.id !== held.id), held]);
};
