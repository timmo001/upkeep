/**
 * What a change to a page does to its decisions, read from the page before and
 * after it: which of the user's it would overturn, claim or hide behind a
 * second entry of the same name, and so whether it waits for them. Pure, so
 * `propose`, the landing and the re-check of waiting rows share one rule, and
 * it's property-tested without a checkout.
 */
import type { Decision } from "@upkeep/api/wiki/Schema";
import { decisionsOf, entriesOf } from "./parse.ts";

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

const countsOf = (markdown: string) => {
  const counts = new Map<string, number>();

  for (const { heading } of entriesOf(markdown))
    counts.set(heading, (counts.get(heading) ?? 0) + 1);

  return counts;
};

/**
 * The headings of the user's decisions that stand as they were while `after`
 * gives their name to one more entry than `before` had. A heading is looked up
 * by name and the first one wins, so the new entry can hide theirs. A pair the
 * page already had isn't one.
 */
export const doubled = (before: string, after: string) => {
  const was = countsOf(before);
  const now = countsOf(after);
  const gone = new Set(overturned(before, after).map((each) => each.heading));

  return [...new Set(theirs(before).map((each) => each.heading))].filter(
    (heading) =>
      !gone.has(heading) && (now.get(heading) ?? 0) > (was.get(heading) ?? 0),
  );
};

/**
 * Whether a change waits for the user when it carries none of their words and
 * they haven't approved it: it overturns or claims a decision of theirs, gives
 * its name to another entry, or changes a page under `automations/`, which
 * changes what runs.
 */
export const waits = (path: string, before: string, after: string) =>
  path.startsWith("automations/") ||
  overturned(before, after).length > 0 ||
  claimed(before, after).length > 0 ||
  doubled(before, after).length > 0;

/** The decisions the change adds, changes, removes or doubles, or `undefined` when it leaves them all as they were. */
export const decisionChange = (before: string, after: string) => {
  const was = decisionsOf(before);
  const now = decisionsOf(after);

  const key = (each: Decision) =>
    `${each.his}\n${each.heading}\n${worded(each.text)}`;

  const touched = [...unmatched(now, was, key), ...unmatched(was, now, key)];
  const second = doubled(before, after);

  if (touched.length === 0 && second.length === 0) return undefined;

  return {
    headings: [...new Set([...touched.map((each) => each.heading), ...second])],
    his: second.length > 0 || touched.some((each) => each.his),
    overturned: overturned(before, after).map(({ heading, text }) => ({
      heading,
      text,
    })),
    ...(second.length > 0 && { doubled: second }),
  };
};
