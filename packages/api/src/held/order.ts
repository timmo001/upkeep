/**
 * Held ordering, a pure module: the order Decisions shows held items in.
 * Named here for the Held part (S5) to implement and property-test; the
 * dashboard uses the same order.
 *
 * Urgent first, then items that ask him by age (oldest first), then the rest
 * by age; superseded and withdrawn items never show.
 */
import { DateTime } from "effect";
import { isSkillsSubject } from "../runs/heal.ts";
import type { Held, HeldKind } from "./Schema.ts";

export type HeldOrder = (items: ReadonlyArray<Held>) => ReadonlyArray<Held>;

/** The kinds that ask him for something, rather than tell him what happened. */
const asksHim: ReadonlySet<HeldKind> = new Set([
  "decision",
  "permission",
  "review",
  "asks-you",
  "wiki-change",
  "unowned-session",
]);

const group = (item: Held) =>
  item.urgent ? 0 : asksHim.has(item.kind) ? 1 : 2;

const compare = (a: Held, b: Held) =>
  group(a) - group(b) ||
  Number(a.state !== "open") - Number(b.state !== "open") ||
  DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const heldOrder: HeldOrder = (items) =>
  items
    .filter((item) => item.state === "open" || item.state === "answered")
    .toSorted(compare);

/** What Decisions groups its list by, in the order the groups show. */
export const categoryOrder = [
  "permission",
  "failure",
  "skill",
  "review",
  "wiki",
  "asks",
  "session",
  "handover",
] as const;

export type Category = (typeof categoryOrder)[number];

/** A skill change names its skill in `about.subject` (`skills:<name>`, from `skillsSubject`), or in the title the older steps gave it. */
const isSkillChange = (item: Held) =>
  isSkillsSubject(item.about.subject) || /^skill change/i.test(item.title);

export const categoryOf = (item: Held): Exclude<Category, "handover"> => {
  if (isSkillChange(item)) return "skill";

  switch (item.kind) {
    case "permission":
      return "permission";
    case "failure":
      return "failure";
    case "wiki-change":
      return "wiki";
    case "asks-you":
      return "asks";
    case "unowned-session":
      return "session";
    case "decision":
    case "review":
    case "output":
    case "landing":
      return "review";
  }
};

/** A permission its coordinator is still answering: nothing says it needs the user until the server passes it on. */
export const answering = (item: {
  readonly kind: string;
  readonly withCoordinator?: unknown;
}) => item.kind === "permission" && item.withCoordinator !== undefined;

/** The open item Decisions shows first: the first, in `heldOrder`, of the first group that has one. */
export const firstShown = (items: ReadonlyArray<Held>): Held | undefined => {
  const open = heldOrder(items).filter((item) => item.state === "open");
  const at = (item: Held) => categoryOrder.indexOf(categoryOf(item));

  return open.toSorted((a, b) => at(a) - at(b))[0];
};
