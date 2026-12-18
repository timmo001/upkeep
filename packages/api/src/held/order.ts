/**
 * Held ordering, a pure module: the order Decisions shows held items in.
 * Named here for the Held part (S5) to implement and property-test; the
 * dashboard uses the same order.
 *
 * Urgent first, then items that ask him by age (oldest first), then the rest
 * by age; superseded and withdrawn items never show.
 */
import type { Held } from "./Schema.ts";

export type HeldOrder = (items: ReadonlyArray<Held>) => ReadonlyArray<Held>;
