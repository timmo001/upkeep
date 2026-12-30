/**
 * What a sheet's area holds that closing it would lose. One with edits of its
 * own to save is a `Guard`, which asks its own question: `unsaved` says whether
 * any are held, and `leave` asks the person first and calls `proceed` only if
 * they let the edits go. Any other says with `holdsText` that it holds typed
 * text, and the sheet asks.
 */
import { Predicate } from "effect";

export interface Guard {
  readonly unsaved: boolean;
  leave(proceed: () => void): void;
}

const isGuard = (
  element: Element | null | undefined,
): element is Guard & Element =>
  Predicate.hasProperty(element, "unsaved") &&
  Predicate.isBoolean(element.unsaved) &&
  Predicate.hasProperty(element, "leave") &&
  Predicate.isFunction(element.leave);

/** The element as a guard, when it is one. */
export const guardOf = (element: Element | null | undefined) =>
  isGuard(element) ? element : undefined;

/** Whether the element says it holds typed text that closing it would lose. */
export const holdsText = (element: Element | null | undefined) =>
  Predicate.hasProperty(element, "holdsText") && element.holdsText === true;
