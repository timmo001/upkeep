/**
 * What a change to a page does to its decisions, read from the page before and
 * after it: which of the user's it would overturn or claim, and so whether it
 * waits for them. Pure, so `propose`, the landing and the re-check of waiting
 * rows share one rule, and it's property-tested without a checkout.
 */
import type { Decision } from "@upkeep/api/wiki/Schema";
import { decisionsOf } from "./parse.ts";

/** A decision's text with its spacing flattened: whitespace alone isn't a difference. */
export const worded = (text: string) => text.replaceAll(/\s+/g, " ").trim();

/** The decisions of `from` with no partner of their own in `against`, where partners share a key. */
const unmatched = (
  from: ReadonlyArray<Decision>,
  against: ReadonlyArray<Decision>,
  key: (decision: Decision) => string,
) => {
  const left = new Map<string, number>();

  for (const each of against)
    left.set(key(each), (left.get(key(each)) ?? 0) + 1);

  return from.filter((each) => {
    const partners = left.get(key(each)) ?? 0;

    if (partners > 0) left.set(key(each), partners - 1);

    return partners === 0;
  });
};

const theirs = (markdown: string) =>
  decisionsOf(markdown).filter((decision) => decision.his);

/** The user's decisions, as `before` words them, that `after` lacks, no longer marks theirs or words differently. */
export const overturned = (before: string, after: string) =>
  unmatched(
    theirs(before),
    theirs(after),
    (each) => `${each.heading}\n${worded(each.text)}`,
  );

/** The decisions `after` marks as the user's that weren't theirs `before`. */
export const claimed = (before: string, after: string) =>
  unmatched(theirs(after), theirs(before), (each) => each.heading);

/**
 * Whether a change waits for the user when it carries none of their words and
 * they haven't approved it: it overturns or claims a decision of theirs, or
 * it changes a page under `automations/`, which changes what runs.
 */
export const waits = (path: string, before: string, after: string) =>
  path.startsWith("automations/") ||
  overturned(before, after).length > 0 ||
  claimed(before, after).length > 0;

/** The decisions the change adds, changes or removes, or `undefined` when it leaves them all as they were. */
export const decisionChange = (before: string, after: string) => {
  const was = decisionsOf(before);
  const now = decisionsOf(after);

  const key = (each: Decision) =>
    `${each.his}\n${each.heading}\n${worded(each.text)}`;

  const touched = [...unmatched(now, was, key), ...unmatched(was, now, key)];

  if (touched.length === 0) return undefined;

  return {
    headings: [...new Set(touched.map((each) => each.heading))],
    his: touched.some((each) => each.his),
    overturned: overturned(before, after).map(({ heading, text }) => ({
      heading,
      text,
    })),
  };
};
