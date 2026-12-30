/**
 * A sheet that holds edits tells the shell, which asks it before the sheet
 * closes: `unsaved` says whether any are held, and `leave` asks the person
 * first and calls `proceed` only if they let the edits go. Groundwork's sheet
 * has no way to refuse its own closing (a popover or dialog does, with
 * `dirty`), so the shell closes it, finds it guarded, and opens it again.
 */
import type { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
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
const holdsText = (element: Element | null) =>
  Predicate.hasProperty(element, "holdsText") && element.holdsText === true;

/**
 * Has a sheet ask before closing only while its area holds unsent text, so
 * text that was sent or deleted again doesn't count. Groundwork marks a sheet
 * edited on any input and says nothing as it closes, but it reads
 * `askBeforeClose` then, so the area is asked at that moment.
 */
export const askBeforeLosingText = (sheet: GwSheet) => {
  Object.defineProperty(sheet, "askBeforeClose", {
    configurable: true,
    get: () => {
      const holds = holdsText(sheet.firstElementChild);

      // It only asks about a sheet marked as edited
      if (holds) Object.assign(sheet, { dirty: true });

      return holds;
    },
    set: () => {},
  });
};
