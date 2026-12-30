/**
 * The one sentence for a session moving down its model list: the Log row,
 * which names the session, and the session view, which doesn't. Pure, so both
 * say it the same way.
 */
import { DateTime } from "effect";
import type { Moved, MoveReason } from "./Schema.ts";

const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const months = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const two = (value: number) => String(value).padStart(2, "0");

/** `Mon 22 Dec 09:00 UTC`: a weekday and date, so a reset a week away isn't mistaken for today's. */
export const whenText = (instant: DateTime.Utc): string => {
  const date = new Date(DateTime.toEpochMillis(instant));

  return `${days[date.getUTCDay()]} ${date.getUTCDate()} ${months[date.getUTCMonth()]} ${two(date.getUTCHours())}:${two(date.getUTCMinutes())} UTC`;
};

export const reasonText: Record<MoveReason, string> = {
  limit: "usage limit",
  context: "too much context for its window",
  provider: "provider error",
};

/** Why a session moved, in words: a saved list, a signed-out provider, a blocked reply, else its reason. */
export const movedReason = (moved: Moved): string => {
  if (moved.listed === true) return "model list changed";

  if (moved.signedOut === true) return "not signed in there";

  return moved.blocked === true
    ? "blocked by the provider"
    : reasonText[moved.reason];
};

/** `Moved <session> from A to B: reason, back at <time>`; without a title, `Moved from A to B: ...`. */
export const movedText = (moved: Moved, title?: string): string =>
  `Moved ${title === undefined ? "" : `${title} `}from ${moved.from} to ${moved.to}: ${movedReason(moved)}${moved.backAt === undefined ? "" : `, back at ${whenText(moved.backAt)}`}`;
