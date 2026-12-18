/**
 * Held ordering, a pure module: the order Decisions shows held items in.
 * Named here for the Held part (S5) to implement and property-test; the
 * dashboard uses the same order.
 *
 * Urgent first, then items that ask him by age (oldest first), then the rest
 * by age; superseded and withdrawn items never show.
 */
import { DateTime } from "effect";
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
