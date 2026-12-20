/**
 * A sheet that holds edits tells the shell, which asks it before the sheet
 * closes: `unsaved` says whether any are held, and `leave` asks the person
 * first and calls `proceed` only if they let the edits go. Groundwork's sheet
 * has no way to refuse its own closing (a popover or dialog does, with
 * `dirty`), so the shell closes it, finds it guarded, and opens it again.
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
